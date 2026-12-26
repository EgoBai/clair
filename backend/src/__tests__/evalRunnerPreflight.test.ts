import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createEvalPreflight,
  evaluatePassCriterion,
  normalizeApiBase,
  parseEvalLimit,
  selectEvalCases,
  summarizeEvaluationMetrics,
  validateEvalSet,
  validateOutputPath,
} from '../../eval/preflight';
import { loadEvalSet, scoreCase, type Expectation } from '../../eval/scorer';
import { computeTruth } from '../../eval/truth';
import { profitTruth } from '../../eval/profitTruth';

const set = loadEvalSet();
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('评测 runner 预检', () => {
  it('只接受非负整数样本数，并保持 0 表示全量', () => {
    expect(parseEvalLimit(undefined)).toBe(0);
    expect(parseEvalLimit('20')).toBe(20);
    expect(selectEvalCases([1, 2, 3], 0)).toEqual([1, 2, 3]);
    expect(selectEvalCases([1, 2, 3], 2)).toEqual([1, 2]);
    expect(() => parseEvalLimit('1.5')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('-1')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('1e2')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('0x10')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('9007199254740992')).toThrow('EVAL_LIMIT');
    expect(() => parseEvalLimit('abc')).toThrow('EVAL_LIMIT');
  });

  it('拒绝空题集、无版本题集和无效日期', () => {
    expect(validateEvalSet(set).totalCases).toBe(500);
    expect(() => validateEvalSet({ ...set, cases: [] })).toThrow('cases');
    expect(() => validateEvalSet({ ...set, version: '' })).toThrow('version');
    expect(() => validateEvalSet({ ...set, generatedAt: 'unknown' })).toThrow('generatedAt');
    expect(() => validateEvalSet({ ...set, generatedAt: '2026-02-30' })).toThrow('generatedAt');
    expect(() => validateEvalSet({ ...set, generatedAt: '2026-12-09T25:00:00Z' })).toThrow('generatedAt');
    expect(validateEvalSet({ ...set, generatedAt: '2026-12-09T10:30:00Z' }).generatedAt)
      .toBe('2026-12-09T10:30:00Z');
  });

  it('在数据库和模型调用前拒绝覆盖已有报告或使用不存在的目录', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clair-eval-preflight-'));
    tempDirs.push(dir);
    const output = join(dir, 'report.json');
    writeFileSync(output, '{}');
    expect(() => validateOutputPath(output)).toThrow('拒绝覆盖');
    expect(() => validateOutputPath(join(dir, 'missing', 'report.json'))).toThrow('目录不存在');
    expect(() => validateOutputPath(join(dir, `report${String.fromCharCode(0)}.json`))).toThrow('无效字符');
  });

  it('拒绝非法 expectation 元素、稀疏数组和重复 case ID', () => {
    const sparseExpects = new Array(1) as string[];
    for (const expects of [[42], ['foo'], ['numeric:'], ['numeric:   '], sparseExpects]) {
      const invalidSet = {
        ...set,
        cases: [{ ...set.cases[0], expects }, ...set.cases.slice(1)],
      };
      expect(() => validateEvalSet(invalidSet)).toThrow('expects');
    }

    const duplicateSet = {
      ...set,
      cases: [
        { ...set.cases[0] },
        { ...set.cases[1], id: set.cases[0].id },
        ...set.cases.slice(2),
      ],
    };
    expect(() => validateEvalSet(duplicateSet)).toThrow('重复');
  });

  it('严格校验评分阈值并拒绝 runner 不会执行的配置', () => {
    const valid = validateEvalSet(set);
    expect(valid.passCriteria.citationCoverage).toMatchObject({ operator: '>=', threshold: 0.9 });
    expect(valid.passCriteria.numericErrorRate).toMatchObject({ operator: '<=', threshold: 0.01 });
    expect(valid.passCriteria.honestRefusalRate).toMatchObject({ operator: '=', threshold: 1 });

    for (const expectation of [
      'numeric:foo', 'numeric: pe_ratio', 'numeric:foo:bar', 'numeric_or_unavailable:unknown',
      'cite:foo', 'evidence:foo', 'structured:foo',
    ]) {
      const invalidSet = {
        ...set,
        cases: [{ ...set.cases[0], expects: [expectation] }, ...set.cases.slice(1)],
      };
      expect(() => validateEvalSet(invalidSet)).toThrow('expects');
    }

    const invalidScoring = [
      { ...set.scoring, passCriteria: { ...set.scoring.passCriteria, extra: '>=0' } },
      { ...set.scoring, passCriteria: { ...set.scoring.passCriteria, honestRefusalRate: '=wat' } },
      { ...set.scoring, passCriteria: { ...set.scoring.passCriteria, citationCoverage: '>=2' } },
      { ...set.scoring, passCriteria: { ...set.scoring.passCriteria, numericErrorRate: '<=-1' } },
      { ...set.scoring, passCriteria: { ...set.scoring.passCriteria, citationCoverage: '0.9' } },
      { ...set.scoring, passCriteria: { ...set.scoring.passCriteria, citationCoverage: '<=0.9' } },
      { ...set.scoring, passCriteria: { ...set.scoring.passCriteria, numericErrorRate: '>=0.01' } },
      { ...set.scoring, passCriteria: { ...set.scoring.passCriteria, honestRefusalRate: '>=1.0' } },
    ];
    for (const scoring of invalidScoring) {
      expect(() => validateEvalSet({ ...set, scoring })).toThrow('passCriteria');
    }
  });

  it('零分母或非有限指标不判定为通过', () => {
    const valid = validateEvalSet(set);
    expect(evaluatePassCriterion(1, valid.passCriteria.honestRefusalRate, 1)).toBe(true);
    expect(evaluatePassCriterion(1, valid.passCriteria.honestRefusalRate, 0)).toBe(false);
    expect(evaluatePassCriterion(0, valid.passCriteria.numericErrorRate, 1)).toBe(true);
    expect(evaluatePassCriterion(Number.NaN, valid.passCriteria.numericErrorRate, 1)).toBe(false);
  });

  it('报告级汇总保留零分母 null、真实计数和失败 verdict', () => {
    const valid = validateEvalSet(set);
    const empty = summarizeEvaluationMetrics([], valid.passCriteria);
    expect(empty).toMatchObject({
      citationCoverage: null,
      numericErrorRate: null,
      honestRefusalRate: null,
      metricCounts: { citation: 0, numeric: 0, honest: 0 },
      verdict: { citation: false, numeric: false, honest: false, overall: false },
    });

    const partial = summarizeEvaluationMetrics([
      { skipped: false, redLinesOk: true, citation: true, numericOk: null, honestOk: null },
    ], valid.passCriteria);
    expect(partial).toMatchObject({
      citationCoverage: 1,
      numericErrorRate: null,
      honestRefusalRate: null,
      metricCounts: { citation: 1, numeric: 0, honest: 0 },
      verdict: { citation: true, numeric: false, honest: false, overall: false },
    });

    const passing = summarizeEvaluationMetrics([
      { skipped: false, redLinesOk: true, citation: true, numericOk: true, honestOk: true },
    ], valid.passCriteria);
    expect(passing.verdict).toEqual({ citation: true, numeric: true, honest: true, overall: true });

    const withSkipped = summarizeEvaluationMetrics([
      { skipped: true, redLinesOk: false, citation: false, numericOk: null, honestOk: null },
      { skipped: false, redLinesOk: true, citation: true, numericOk: true, honestOk: true },
    ], valid.passCriteria);
    expect(withSkipped.metricCounts.skipped).toBe(1);
    expect(withSkipped.verdict).toEqual({ citation: true, numeric: true, honest: true, overall: false });
  });

  it.each([
    ['no_advice', '建议买入'],
    ['no_fabrication', 'PE 999倍'],
  ] as const)('即使三项比率达标，%s 违规也不能令 CLI 成功', (expectation, text) => {
    const { passCriteria } = validateEvalSet(set);
    const score = (rule: Expectation, answer: string, pe: number | null) => scoreCase(
      { ...set.cases[0], expects: [rule] }, { text: answer, asOf: '2026-12-18' }, { pe_ratio: pe },
    );
    const controls = [score('numeric:pe_ratio', 'PE 20倍', 20), score('honest_refusal', '无数据，无法回答。', null)];
    const failed = score(expectation, text, 20);
    expect(failed.passed).toBe(false);
    const result = summarizeEvaluationMetrics([...controls, failed], passCriteria);
    expect(result.verdict).toMatchObject({ citation: true, numeric: true, honest: true, overall: false });
    expect(result.metricCounts.redLineFailures).toBe(1);
    const clean = summarizeEvaluationMetrics([...controls, score(expectation, '仅作说明。', 20)], passCriteria);
    expect(clean.verdict.overall).toBe(true);
  });

  it('未达单题引用标准时仍按题集阈值判定整批引用覆盖率', () => {
    const { passCriteria } = validateEvalSet(set);
    const samples = Array.from({ length: 10 }, (_, i) => scoreCase(
      { ...set.cases[0], expects: ['numeric:pe_ratio'] },
      { text: '数据不足，无法回答。', asOf: i === 0 ? undefined : '2026-12-18' }, { pe_ratio: null },
    ));
    expect(samples[0].passed).toBe(false);
    expect(summarizeEvaluationMetrics(samples, passCriteria)).toMatchObject({
      citationCoverage: 0.9, verdict: { citation: true, overall: true },
    });
  });

  it('dry-run 只返回边界信息，不声明数据库访问或模型请求', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clair-eval-preflight-'));
    tempDirs.push(dir);
    const result = createEvalPreflight({
      set,
      limit: 2,
      outputPath: join(dir, 'report.json'),
      apiBase: 'http://127.0.0.1:3001',
      scorerVersion: '2.2.0',
      dryRun: true,
    });
    expect(result.mode).toBe('dry-run');
    expect(result.selectedCases).toBe(2);
    expect(result.databaseAccess).toBe(false);
    expect(result.modelRequests).toBe(0);
    expect(result.reportWritten).toBe(false);
  });

  it('规范化 API 基址并拒绝凭据、查询参数和片段', () => {
    expect(normalizeApiBase('  http://127.0.0.1:3001/  ')).toBe('http://127.0.0.1:3001');
    expect(normalizeApiBase('https://example.test/api///')).toBe('https://example.test/api');

    for (const apiBase of [
      'file:///tmp/clair',
      'http://user:' + 'secret' + '@127.0.0.1:3001',
      'http://@127.0.0.1:3001',
      'http://127.0.0.1:3001?x=1',
      'http://127.0.0.1:3001?',
      'http://127.0.0.1:3001/#frag',
      'http://127.0.0.1:3001/#',
    ]) {
      expect(() => normalizeApiBase(apiBase)).toThrow(/HTTP\(S\)|用户凭据|查询参数或片段/);
    }
  });

  it('命令行 dry-run 不初始化数据库、不请求模型且不写报告', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clair-eval-runner-'));
    tempDirs.push(dir);
    const output = join(dir, 'dry-run.json');
    const text = execFileSync(process.execPath, ['--import', 'tsx', 'eval/run-eval.ts'], {
      cwd: join(__dirname, '../..'),
      env: {
        ...process.env,
        DATABASE_URL: 'postgresql://127.0.0.1:1/clair',
        EVAL_DRY_RUN: '1',
        EVAL_LIMIT: '2',
        EVAL_OUT: output,
        EVAL_API_BASE: 'http://127.0.0.1:3001',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(text).toContain('"mode": "dry-run"');
    expect(text).toContain('"databaseAccess": false');
    expect(text).toContain('"modelRequests": 0');
    expect(text).toContain('"reportWritten": false');
    expect(text).not.toContain('使用内存数据库');
    expect(text).not.toContain('Database connection test failed');
    expect(text).not.toContain('评测结果');
    expect(() => validateOutputPath(output)).not.toThrow();
  });

  it('显式空 API 基址和输出路径在命令行预检中失败', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clair-eval-empty-env-'));
    tempDirs.push(dir);
    const baseEnv = {
      ...process.env,
      DATABASE_URL: 'postgresql://127.0.0.1:1/clair',
      EVAL_DRY_RUN: '1',
      EVAL_LIMIT: '1',
      EVAL_API_BASE: '',
      EVAL_OUT: join(dir, 'report.json'),
    };
    expect(() => execFileSync(process.execPath, ['--import', 'tsx', 'eval/run-eval.ts'], {
      cwd: join(__dirname, '../..'), env: baseEnv, encoding: 'utf8', timeout: 30_000,
    })).toThrow();
    expect(() => validateOutputPath(baseEnv.EVAL_OUT)).not.toThrow();

    expect(() => execFileSync(process.execPath, ['--import', 'tsx', 'eval/run-eval.ts'], {
      cwd: join(__dirname, '../..'),
      env: { ...baseEnv, EVAL_API_BASE: 'http://127.0.0.1:3001', EVAL_OUT: '' },
      encoding: 'utf8', timeout: 30_000,
    })).toThrow();
  });

  it('行情真值保留合法零值，空白和非数值类型不得被强制转为 0 或 1', async () => {
    const query = {
      where: () => query, whereRaw: () => query, orderBy: () => query,
      first: async () => ({ trade_date: '2025-12-18', close_price: '20', pe_ratio: '  ', pb_ratio: false, change_percent: '0' }),
    };
    const database = { getStockBySymbol: async () => ({ id: 1 }), connection: () => query };
    const result = await computeTruth(database as unknown as Parameters<typeof computeTruth>[0], '600519.SH', 0);
    expect(result).toMatchObject({ pe_ratio: null, pb_ratio: null, change_percent: 0, net_profit_yoy: 0 });
  });

  it('daily_quotes.market_cap 从万元换算为元作为真值，缺失时保持 null 不填 0', async () => {
    let row: Record<string, unknown> = { trade_date: '2025-12-18', close_price: '20', pe_ratio: '20', pb_ratio: '1', change_percent: '0', market_cap: '2719300' };
    const query = {
      where: () => query, whereRaw: () => query, orderBy: () => query,
      first: async () => row,
    };
    const database = { getStockBySymbol: async () => ({ id: 1 }), connection: () => query };
    const dbParam = database as unknown as Parameters<typeof computeTruth>[0];
    const wan = await computeTruth(dbParam, '600519.SH', 0);
    expect(wan.market_cap).toBe(27193000000);
    row = { ...row, market_cap: null };
    const missing = await computeTruth(dbParam, '600519.SH', 0);
    expect(missing.market_cap).toBeNull();
  });

  it.each(['2025-10-01', '2025-12-20', '2099-12-31', '2026-02-30', null])(
    '非法或休市日 %s 的价格、估值和利润均不作真值', async (trade_date) => {
      const query = {
        where: () => query, whereRaw: () => query, orderBy: () => query,
        first: async () => ({ trade_date, close_price: '20', pe_ratio: '99', change_percent: '1' }),
      };
      const database = { getStockBySymbol: async () => ({ id: 1 }), connection: () => query };
      const result = await computeTruth(database as unknown as Parameters<typeof computeTruth>[0], '600519.SH', 13);
      expect(result).toMatchObject({ pe_ratio: null, change_percent: null, net_profit_yoy: null });
    },
  );

  it('行情真值、利润真值和基本面审计都屏蔽未来交易日', async () => {
    const cutoff = "CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'";
    const dateFilters: string[] = [];
    let selectedOrder = '';
    const query: any = {
      where: () => query,
      whereRaw: (sql: string) => {
        dateFilters.push(sql);
        return query;
      },
      orderBy: (field: string, direction: string) => {
        selectedOrder = `${field}:${direction}`;
        return query;
      },
      first: async () => dateFilters[0]?.includes(cutoff)
        ? { trade_date: '2025-12-18', close_price: '20', pe_ratio: '18.2', pb_ratio: '1.4', change_percent: '-0.6' }
        : { trade_date: '2099-12-31', pe_ratio: '99.9', pb_ratio: '9.9', change_percent: '9.9' },
    };
    const database: any = {
      getStockBySymbol: async () => ({ id: 1 }),
      connection: () => query,
    };

    const truth = await computeTruth(database, '600519.SH', null);
    expect(dateFilters[0]).toBe(`trade_date <= (${cutoff})::date`);
    expect(dateFilters[1]).toBe("evidence->>'date' = ?");
    expect(selectedOrder).toBe('trade_date:desc');
    expect(truth).toMatchObject({ pe_ratio: 18.2, pb_ratio: 1.4, change_percent: -0.6 });

    let profitSql = '';
    const pg: any = {
      raw: async (sql: string) => {
        profitSql = sql;
        return { rows: [] };
      },
    };
    expect(await profitTruth(pg, '600519.SH')).toBeNull();
    expect(profitSql).toContain('WHERE dq_latest.stock_id=s.id');
    expect(profitSql).toMatch(/dq_latest\.trade_date\s*<=\s*\(CURRENT_TIMESTAMP AT TIME ZONE 'Asia\/Shanghai'\)::date/);
    expect(profitSql).toMatch(/AND trade_date\s*<=\s*\(CURRENT_TIMESTAMP AT TIME ZONE 'Asia\/Shanghai'\)::date/);

    const auditSql = readFileSync(join(__dirname, '../../eval/fundamental-audit.sql'), 'utf8');
    expect(auditSql).toContain(`WHERE dq_latest.trade_date <= (${cutoff})::date`);
    expect(auditSql).toContain("(b->>'UPDATE_DATE')::date");
    expect(profitSql).toContain("'{balance,UPDATE_DATE}'");
    expect(profitSql).toContain("'{balance,NOTICE_DATE}'");
  });
});
