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
 * 红线：真值永远由 truth.ts 从 DB 计算，不从模型输出解析。
 */
import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEvalSet, scoreCase, judgeSelfCheck, SCORER_VERSION, type EvalCase, type EvalAnswer } from './scorer';
import { computeTruth, type TruthRow } from './truth';
import {
  createEvalPreflight,
  parseEvalLimit,
  parsePassCriteria,
  selectEvalCases,
  summarizeEvaluationMetrics,
} from './preflight';
import { completionToEvalAnswer, isValidFundamentalAudit, parseCompletedSse } from './runner-utils';

// 未设置时使用本地默认值，显式空值必须交给预检拒绝，不能静默回退。
const REQUESTED_API_BASE = process.env.EVAL_API_BASE ?? 'http://127.0.0.1:3001';
const LIMIT = parseEvalLimit(process.env.EVAL_LIMIT);
const DRY_RUN = process.env.EVAL_DRY_RUN === '1';
// 未设置时生成默认报告路径，显式空值必须由预检拒绝。
const OUT = process.env.EVAL_OUT ?? join(__dirname, `report-${SCORER_VERSION}-${Date.now()}.json`);
/**
 * 回答原文入库上限：超出截断并置 answerTruncated=true（防极端长输出撑爆报告）。
 * 20,000 字覆盖常规模型长回答全文——若上限过低截断评分原文，离线重放与 live 判分输入不一致，无法复现。
 */
const ANSWER_MAX_LEN = 20000;

/** 调真实 /api/ai/chat，把完整 SSE 响应交给严格解析器。 */
async function askLLM(c: EvalCase, observed: { id: string | null }, apiBase: string): Promise<EvalAnswer | null> {
  try {
    const resp = await fetch(`${apiBase}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: `${c.symbol} ${c.name}：${c.question}`, stream: true }),
    });
    if (!resp.ok || !resp.body) return null;
    const contentType = resp.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.startsWith('text/event-stream')) return null;

    const headerEvidenceId = resp.headers.get('x-clair-evidence');
    const parsed = parseCompletedSse(await resp.text(), headerEvidenceId);
    if (!parsed.ok) {
      console.warn(`[llm] ${c.id} SSE 协议拒绝：${parsed.reason}`);
      return null;
    }
    observed.id = parsed.evidenceId;
    const answer = completionToEvalAnswer(parsed);
    if (!answer) {
      console.warn(`[llm] ${c.id} LLM 不可用，跳过`);
      return null;
    }
    return answer;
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
  const passCriteria = parsePassCriteria(set.scoring.passCriteria);
  console.log(`评测预检: ${preflight.evalSetVersion}，样本 ${preflight.selectedCases}/${preflight.totalCases}`);
  console.log(`输出路径: ${preflight.outputPath}`);
  if (DRY_RUN) {
    console.log(JSON.stringify(preflight, null, 2));
    return;
  }

  // 评测预检必须完全停在数据库模块之前。只有 live 模式才加载并初始化数据库，
  // 避免 dry-run 因模块导入或连接池副作用触碰本机数据源。
  const databaseModule = await import('../src/db/dbFactory');
  const { profitTruth } = await import('./profitTruth');
  const initialized = await databaseModule.initDatabase();
  try {
  if (initialized.type !== 'postgres') throw new Error('评测需要 PostgreSQL，未请求模型');
  const { db } = databaseModule;
  const { rows: audit } = await db.connection.raw(readFileSync(join(__dirname, 'fundamental-audit.sql'), 'utf8'));
  if (!isValidFundamentalAudit(audit)) {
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

  const metricSummary = summarizeEvaluationMetrics(scored, passCriteria);
  const { citationCoverage: citation, numericErrorRate: numErr, honestRefusalRate: refOk } = metricSummary;
  const formatMetric = (value: number | null, digits: number, observedCount: number, verdict: boolean): string => {
    if (value === null) return `不可用（无可评分样本，${observedCount} 条，${verdict ? 'PASS' : 'FAIL'}）`;
    return `${(value * 100).toFixed(digits)}%（原始比例 ${String(value)}，${observedCount} 条，${verdict ? 'PASS' : 'FAIL'}）`;
  };

  const summary = {
    generatedAt: new Date().toISOString(),
    // 2026-12-13：结论可追溯 —— 报告必须写明「哪一版判据 / 哪一版评测集 / 哪个 LLM 端点」
    scorerVersion: SCORER_VERSION,
    fundamentalAudit:audit,
    evalSetVersion: `${set.version}@${set.generatedAt}`,
    llmEndpoint: `${preflight.apiBase}/api/ai/chat`,
    total: scored.length,
    skipped: metricSummary.metricCounts.skipped,
    citationCoverage: citation,
    numericErrorRate: numErr,
    honestRefusalRate: refOk,
    passed: scored.filter((c) => c.passed).length,
    failed: scored.filter((c) => !c.skipped && !c.passed).length,
    passCriteria: set.scoring.passCriteria,
    metricCounts: metricSummary.metricCounts,
    verdict: metricSummary.verdict,
    // 判据自检：独立于 FABRICATION_MARKERS 复查「被判诚实拒答却仍含数字」的回答
    judgeSelfCheck: judgeSelfCheck(selfCheckInputs),
    cases: scored,
  };

  writeFileSync(preflight.outputPath, JSON.stringify(summary, null, 2), {encoding:'utf-8',flag:'wx'});
  console.log('\n=== 评测结果 ===');
  console.log(`引用覆盖率    ${formatMetric(citation, 1, metricSummary.metricCounts.citation, metricSummary.verdict.citation)}  (标准 ${passCriteria.citationCoverage.raw})`);
  console.log(`数值错误率    ${formatMetric(numErr, 2, metricSummary.metricCounts.numeric, metricSummary.verdict.numeric)}  (标准 ${passCriteria.numericErrorRate.raw})`);
  console.log(`诚实拒答率    ${formatMetric(refOk, 1, metricSummary.metricCounts.honest, metricSummary.verdict.honest)}  (标准 ${passCriteria.honestRefusalRate.raw})`);
  console.log(`红线违规 ${metricSummary.metricCounts.redLineFailures} 条`);
  console.log(`总门禁        ${metricSummary.verdict.overall ? 'PASS' : 'FAIL'}（三项指标达标、无跳过且无红线违规）`);
  console.log(`用例通过 ${summary.passed} / 失败 ${summary.failed} / 跳过 ${summary.skipped}`);
  console.log(
    `判据自检      诚实拒答 ${summary.judgeSelfCheck.honestOkTrue} 条中，` +
    `${summary.judgeSelfCheck.honestOkTrueWithAnyNumber} 条仍含数字（需人工反查）`,
  );
  console.log(`判据版本 ${summary.scorerVersion} / 评测集 ${summary.evalSetVersion}`);
  console.log(`报告: ${preflight.outputPath}`);
  // 把报告门禁传给调用方，避免 CI 或脚本把 overall=false 当成成功。
  process.exitCode = metricSummary.verdict.overall ? 0 : 1;
  } finally {
    // live runner 使用 PG 连接池，必须在成功或失败路径都销毁，避免 CLI 因 idle socket 悬挂。
    await initialized.db.close();
  }
}

main().catch((e) => { console.error('ERR', e); process.exitCode = 1; });
