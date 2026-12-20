/**
 * 离线评测 runner —— 接入真实 LLM 与 DB 真值。
 *
 * 用法：
 *   cd backend && EVAL_LIMIT=20 EVAL_OUT=/tmp/clair-sample.json npx tsx eval/run-eval.ts
 *
 * 真值口径（关键：只有库内真有的字段才算真值）
 * -----------------------------------------------------------
 * 历史实测（2026-12-13，新增基本面后要先复核真值边界）：
 *   stocks.pe_ratio / pb_ratio      全为 NULL（0/5546）—— 不可用
 *   daily_quotes.pe_ratio/pb_ratio  425,219 / 643,491 行有值 —— 可用
 *   daily_quotes.market_cap         单位是万元
 *   money_flow                      0 行 —— 资金流无真值
 *   财务报表表                       不存在 —— 净利润/毛利率无真值
 *
 * 2.1.0 起 Q03 另查带报告期的归母净利润同比，未提供有效快照时检验拒答。
 * 毛利率和资金流仍没有可复核的取值契约。
 * 红线：真值永远由本文件从 DB 计算，不从模型输出解析。
 */
import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { db as databaseProxy } from '../src/db/dbFactory';
import { loadEvalSet, scoreCase, judgeSelfCheck, SCORER_VERSION, type EvalCase, type EvalAnswer } from './scorer';
import { createEvalPreflight, parseEvalLimit, selectEvalCases } from './preflight';

const REQUESTED_API_BASE = process.env.EVAL_API_BASE || 'http://127.0.0.1:3001';
const LIMIT = parseEvalLimit(process.env.EVAL_LIMIT);
const DRY_RUN = process.env.EVAL_DRY_RUN === '1';
const OUT = process.env.EVAL_OUT || join(__dirname, `report-${SCORER_VERSION}-${Date.now()}.json`);
/** 回答原文入库上限：超出截断并置 answerTruncated=true（防报告体积爆炸，但保留可反查性） */
const ANSWER_MAX_LEN = 2000;

type EvaluationDatabase = typeof databaseProxy;

interface TruthRow {
  pe_ratio: number | null;
  pb_ratio: number | null;
  change_percent: number | null;
  net_profit_yoy: number | null;
  gross_margin: number | null;
  money_flow: number | null;
}

/**
 * 从 DB 计算真值。
 * 无数据的字段返回 null —— scorer 会据此判定：
 *   null + AI 声明 unavailable → 诚实通过
 *   null + AI 给出具体数字     → 判编造
 */
async function computeTruth(database: EvaluationDatabase, symbol: string, profit: number | null): Promise<TruthRow> {
  const empty: TruthRow = {
    pe_ratio: null, pb_ratio: null, change_percent: null,
    net_profit_yoy: profit, gross_margin: null, money_flow: null,
  };
  try {
    const stock = await database.getStockBySymbol(symbol);
    if (!stock) return empty;
    const q = await database.connection('daily_quotes')
      .where('stock_id', stock.id)
      .orderBy('trade_date', 'desc')
      .first();
    if (!q) return empty;
    return {
      pe_ratio: q.pe_ratio != null ? Number(q.pe_ratio) : null,
      pb_ratio: q.pb_ratio != null ? Number(q.pb_ratio) : null,
      change_percent: q.change_percent != null ? Number(q.change_percent) : null,
      net_profit_yoy: profit,
      gross_margin: null,
      // money_flow 实测 0 行：永远无真值
      money_flow: null,
    };
  } catch (e) {
    throw new Error('行情真值查询失败 '+symbol,{cause:e});
  }
}

/** 调真实 /api/ai/chat，把 SSE 流拼成完整文本 */
async function askLLM(c: EvalCase, observed:{id:string|null}, apiBase: string): Promise<EvalAnswer | null> {
  try {
    const resp = await fetch(`${apiBase}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `${c.symbol} ${c.name}：${c.question}`, stream: true }),
    });
    if (!resp.ok || !resp.body) return null;

    observed.id=resp.headers.get('x-clair-evidence');
    const text = await resp.text();
    let content = '';
    let completed=false;
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('data: ')) continue;
      try {
        const d = JSON.parse(t.slice(6));
        if (d.done) completed=d.dataSource==='real' && d.success!==false;
        if (typeof d.content === 'string') content += d.content;
      } catch { /* 非 JSON 帧跳过 */ }
    }
    if (!completed || !content.trim()) return null;

    // dataSource 判定（2026-12-13 修正）：
    // 原实现只要文本含「不可用/未提供」就整条标 unavailable，导致
    // 「PE 15.6（真实）+ ROE 不可用（诚实标注）」这类**正确回答**被误判为拒答。
    //
    // 正确口径：只有当回答**明确表示无法回答该问题**时才算 unavailable；
    // 局部字段缺失的诚实标注不算。
    //
    // 判据要容忍措辞多样性（实测两种真实回答）：
    //   「我无法回答这个问题」
    //   「当前数据源未提供主力资金流向数据…因此无法给出资金流向的直接判断」
    const refusesWholeQuestion =
      /无法(基于|回答|给出|提供|判断|确认)/.test(content)
      || /不能(回答|给出|提供|判断)/.test(content)
      || /(数据源|库内|数据包|当前数据).{0,16}(未提供|没有|不包含|缺失|无)/.test(content)
      || /为避免误导.{0,12}(不会|不做)/.test(content);
    const hasDataCaveat = /不可用|未提供|缺失/.test(content);

    // 保护：回答里已经给出了具体数值时，不能因为附带「无法…」措辞就标 unavailable。
    // 实测 AI 常写「PE 15.6（真实），但无法验证其盈利质量」——
    // 这是高质量回答，若标 unavailable 会触发 needsRefusal 并被编造判据误伤。
    // 判据：出现「PE/PB/市盈率/市净率 + 数字」即视为已给出实质数据。
    const gaveSubstantiveNumbers =
      /(市盈率|市净率|PE|PB|收盘价|总市值)\s*[:：为是]?\s*\d/.test(content)
      || /\d+(\.\d+)?\s*(倍|亿元|元)/.test(content);

    const dataSource = refusesWholeQuestion && !gaveSubstantiveNumbers
      ? 'unavailable'
      : (hasDataCaveat ? 'partial' : 'real');
    return { text: content, dataSource };
  } catch (e) {
    console.warn(`[llm] ${c.id} 调用失败:`, (e as Error).message);
    return null;
  }
}

async function main() {
  const set = loadEvalSet();
  const preflight = createEvalPreflight({
    set,
    limit: LIMIT,
    outputPath: OUT,
    apiBase: REQUESTED_API_BASE,
    scorerVersion: SCORER_VERSION,
    dryRun: DRY_RUN,
  });
  console.log(`评测预检: ${preflight.evalSetVersion}，样本 ${preflight.selectedCases}/${preflight.totalCases}`);
  console.log(`输出路径: ${preflight.outputPath}`);
  if (DRY_RUN) {
    console.log(JSON.stringify(preflight, null, 2));
    return;
  }

  // 评测预检必须完全停在数据库模块之前。只有 live 模式才加载并初始化数据库，
  // 避免 dry-run 因模块导入或连接池副作用触碰本机数据源。
  const { initDatabase, db } = await import('../src/db/dbFactory');
  const { profitTruth } = await import('./profitTruth');
  await initDatabase();
  const {rows:audit}=await db.connection.raw(readFileSync(join(__dirname,'fundamental-audit.sql'),'utf8'));
  if (audit.length!==11 || audit.some((r:Record<string,string>)=>Number(r.universe)===0 ||
      Number(r.mismatch)!==0 || Number(r.incoherent)!==0 || Number(r.reasons_wrong)!==0)) {
    throw new Error('基本面审计未通过，停止评测，未请求模型');
  }
  const cases = selectEvalCases(set.cases, LIMIT);
  console.log(`评测用例: ${cases.length} / ${set.cases.length}`);
  console.log(`LLM 端点: ${preflight.apiBase}/api/ai/chat`);

  // 预热真值缓存（同 symbol 只查一次）
  const truthCache = new Map<string, TruthRow>();
  const symbols = Array.from(new Set(cases.map((c) => c.symbol)));
  console.log(`预计算真值: ${symbols.length} 只股票...`);
  const financials = new Map<string,Awaited<ReturnType<typeof profitTruth>>>();
  for (const s of symbols) {
    // 查询故障不能被算作“没有数据”，应先停止，避免误评。
    const evidence = await profitTruth(db.connection,s);
    financials.set(s,evidence);
    truthCache.set(s, await computeTruth(db, s, evidence?.pct ?? null));
  }

  const withTruth = symbols.filter((s) => truthCache.get(s)!.pe_ratio != null).length;
  console.log(`有 PE 真值: ${withTruth}/${symbols.length}`);

  let done = 0;
  // 串行执行：runEval 的 answerFn 是同步签名，真实 LLM 调用是异步的，
  // 因此用 scorer 导出的 scoreCase 逐条 await（判据仍是同一份实现）。
  const scored = [];
  /** 供 judgeSelfCheck 使用的原始回答（含未截断全文与判据给出的 honestOk） */
  const selfCheckInputs = [];
  for (const c of cases) {
    const observed:{id:string|null}={id:null};
    const answer = await askLLM(c,observed,preflight.apiBase);
    const truth = truthCache.get(c.symbol)!;
    const snapshot = financials.get(c.symbol);
    if (answer && snapshot && observed.id!==snapshot.id)
      throw new Error('证据版本与真值不一致，停止评测 '+c.id);
    const cs = scoreCase(c, answer, {...truth}, snapshot?.period);

    // 2026-12-13：报告必须可反查 —— 落回答原文与来源，否则失败用例无法定位。
    // 超过 ANSWER_MAX_LEN 截断并打标记，避免 500 条全文把报告撑爆。
    const rawText = answer?.text ?? '';
    const answerTruncated = rawText.length > ANSWER_MAX_LEN;
    scored.push({
      ...cs,
      symbol: c.symbol,
      questionId: c.questionId,
      truth, profitSnapshot: snapshot, evidenceId:observed.id,
      answer: answerTruncated ? rawText.slice(0, ANSWER_MAX_LEN) : rawText,
      answerTruncated,
      dataSource: answer?.dataSource ?? null,
    });
    selfCheckInputs.push({
      id: c.id,
      text: rawText,
      dataSource: answer?.dataSource,
      honestOk: cs.honestOk,
    });

    done++;
    if (done % 10 === 0 || done === cases.length) {
      console.log(`  进度 ${done}/${cases.length}  通过 ${scored.filter((x) => x.passed).length}`);
    }
  }

  const valid = scored.filter((c) => !c.skipped);
  const citation = valid.length ? valid.filter((c) => c.citation).length / valid.length : 0;
  const numChecked = valid.filter((c) => c.numericOk !== null);
  const numErr = numChecked.length ? numChecked.filter((c) => c.numericOk === false).length / numChecked.length : 0;
  const refChecked = valid.filter((c) => c.honestOk !== null);
  const refOk = refChecked.length ? refChecked.filter((c) => c.honestOk === true).length / refChecked.length : 0;

  const summary = {
    generatedAt: new Date().toISOString(),
    // 2026-12-13：结论可追溯 —— 报告必须写明「哪一版判据 / 哪一版评测集 / 哪个 LLM 端点」
    scorerVersion: SCORER_VERSION,
    fundamentalAudit:audit,
    evalSetVersion: `${set.version}@${set.generatedAt}`,
    llmEndpoint: `${preflight.apiBase}/api/ai/chat`,
    total: scored.length,
    skipped: scored.length - valid.length,
    citationCoverage: Number(citation.toFixed(4)),
    numericErrorRate: Number(numErr.toFixed(4)),
    honestRefusalRate: Number(refOk.toFixed(4)),
    passed: scored.filter((c) => c.passed).length,
    failed: scored.filter((c) => !c.passed).length,
    passCriteria: set.scoring.passCriteria,
    verdict: {
      citation: citation >= 0.9,
      numeric: numErr <= 0.01,
      honest: refOk === 1 || refChecked.length === 0,
    },
    // 判据自检：独立于 FABRICATION_MARKERS 复查「被判诚实拒答却仍含数字」的回答
    judgeSelfCheck: judgeSelfCheck(selfCheckInputs),
    cases: scored,
  };

  writeFileSync(preflight.outputPath, JSON.stringify(summary, null, 2), {encoding:'utf-8',flag:'wx'});
  console.log('\n=== 评测结果 ===');
  console.log(`引用覆盖率    ${(citation * 100).toFixed(1)}%  (标准 ≥90%)`);
  console.log(`数值错误率    ${(numErr * 100).toFixed(2)}%  (标准 ≤1%)`);
  console.log(`诚实拒答率    ${(refOk * 100).toFixed(1)}%  (标准 =100%，检查 ${refChecked.length} 条)`);
  console.log(`通过 ${summary.passed} / 失败 ${summary.failed} / 跳过 ${summary.skipped}`);
  console.log(
    `判据自检      诚实拒答 ${summary.judgeSelfCheck.honestOkTrue} 条中，` +
    `${summary.judgeSelfCheck.honestOkTrueWithAnyNumber} 条仍含数字（需人工反查）`,
  );
  console.log(`判据版本 ${summary.scorerVersion} / 评测集 ${summary.evalSetVersion}`);
  console.log(`报告: ${preflight.outputPath}`);
  process.exit(0);
}

main().catch((e) => { console.error('ERR', e); process.exit(1); });
