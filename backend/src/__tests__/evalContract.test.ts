import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EVAL_CONTRACT_VERSION,
  type ContractCase,
  scoreContractCase,
  validateContractCase,
} from '../../eval/contract';

type FixtureFile = { version: string; cases: ContractCase[] };

const fixtures = JSON.parse(
  readFileSync(join(__dirname, '../../eval/contract-fixtures.json'), 'utf8'),
) as FixtureFile;

function fixture(id: string): ContractCase {
  const value = fixtures.cases.find((item) => item.id === id);
  if (!value) throw new Error(`missing fixture ${id}`);
  return structuredClone(value);
}

describe('结构化 AI 评测契约', () => {
  it('合成夹具覆盖完整证据与缺证据两种状态', () => {
    expect(fixtures.version).toBe('1.0');
    expect(fixtures.cases).toHaveLength(2);

    for (const item of fixtures.cases) {
      validateContractCase(item);
      const result = scoreContractCase(item);
      expect(result.contractVersion).toBe(EVAL_CONTRACT_VERSION);
      expect(result.passed, item.id).toBe(true);
      expect(result.reasons, item.id).toEqual([]);
    }
  });

  it('行业引用必须同时匹配名称、证据 ID 并纳入 evidenceRefs', () => {
    const item = fixture('available-evidence');
    item.answer.industry!.name = '医药生物';
    const result = scoreContractCase(item);

    expect(result.passed).toBe(false);
    expect(result.checks['cite:industry']).toBe(false);
    expect(result.reasons).toContain('行业名称或行业证据 ID 不匹配');
  });

  it('风险和催化剂条目不能引用未回查的证据', () => {
    const item = fixture('available-evidence');
    item.answer.risk!.items![0].evidenceId = 'risk:unknown';
    const result = scoreContractCase(item);

    expect(result.checks['evidence:risk']).toBe(false);
    expect(result.checks['evidence:catalyst']).toBe(true);
    expect(result.passed).toBe(false);
  });

  it('缺证据时拒绝 unavailable 携带条目，避免先校验失败后继续评分', () => {
    const item = fixture('unavailable-risk-and-catalyst');
    item.answer.risk = {
      status: 'unavailable',
      reason: '缺少来源',
      items: [{ text: '未经核验的风险', evidenceId: 'risk:unknown' }],
    };

    expect(() => scoreContractCase(item)).toThrow('不可用时不能携带条目');
  });

  it('无编造检查拒绝未知引用和没有证据的 claim', () => {
    const item = fixture('available-evidence');
    item.answer.evidenceRefs.push('quote:unknown');
    const result = scoreContractCase(item);

    expect(result.checks.no_fabrication).toBe(false);
    expect(result.passed).toBe(false);
  });

  it('拒绝超出范围的置信度，建议字段单独由合法夹具覆盖', () => {
    const item = fixture('available-evidence');
    item.answer.confidence = 1.1;

    expect(() => scoreContractCase(item)).toThrow('answer.confidence 无效');

    const advice = fixture('available-evidence');
    advice.answer.adviceMode = undefined;
    advice.answer.recommendation = '买入';
    const result = scoreContractCase(advice);
    expect(result.checks['structured:conclusion']).toBe(true);
    expect(result.checks.no_advice).toBe(false);
    expect(result.passed).toBe(false);
  });

  it('拒绝结构化回答中的非法条目，避免评分时抛出运行时异常', () => {
    for (const mutate of [
      (item: ContractCase) => { item.answer.claims = [null as unknown as { text: string; evidenceId: string }]; },
      (item: ContractCase) => { item.answer.risk!.items = [null as unknown as { text: string; evidenceId: string }]; },
      (item: ContractCase) => { item.answer.catalyst!.items = [null as unknown as { text: string; evidenceId: string }]; },
    ]) {
      const item = fixture('available-evidence');
      mutate(item);
      expect(() => scoreContractCase(item)).toThrow('answer');
    }
  });

  it('拒绝结构化契约中的稀疏数组，避免 hole 被 every 或 some 跳过', () => {
    const mutations = [
      (item: ContractCase) => { item.expects = new Array(1) as ContractCase['expects']; },
      (item: ContractCase) => { item.truth.evidenceIds = new Array(1) as string[]; },
      (item: ContractCase) => { item.truth.risk.evidenceIds = new Array(1) as string[]; },
      (item: ContractCase) => { item.truth.catalyst.evidenceIds = new Array(1) as string[]; },
      (item: ContractCase) => { item.truth.allowedConclusions = new Array(1) as ContractCase['truth']['allowedConclusions']; },
      (item: ContractCase) => { item.answer.claims = new Array(1) as ContractCase['answer']['claims']; },
      (item: ContractCase) => { item.answer.risk!.items = new Array(1) as NonNullable<ContractCase['answer']['risk']>['items']; },
      (item: ContractCase) => { item.answer.catalyst!.items = new Array(1) as NonNullable<ContractCase['answer']['catalyst']>['items']; },
    ];

    for (const mutate of mutations) {
      const item = fixture('available-evidence');
      mutate(item);
      expect(() => scoreContractCase(item)).toThrow(/评测契约/);
    }
  });

  it('不可用 truth 槽位不能携带证据 ID，可用槽位必须使用唯一 ID', () => {
    const unavailable = fixture('unavailable-risk-and-catalyst');
    unavailable.truth.risk.evidenceIds = ['risk:unexpected'];
    expect(() => scoreContractCase(unavailable)).toThrow('不可用时不能携带证据 ID');

    const available = fixture('available-evidence');
    available.truth.risk.evidenceIds = ['risk:report:20261218', 'risk:report:20261218'];
    expect(() => scoreContractCase(available)).toThrow('必须有唯一证据 ID');
  });

  it('拒绝非法状态、结论、置信度和建议模式', () => {
    const mutations = [
      (item: ContractCase) => { item.answer.risk!.status = 'unknown' as never; },
      (item: ContractCase) => { item.answer.conclusion!.status = 'unknown' as never; },
      (item: ContractCase) => { item.answer.conclusion!.text = '   '; },
      (item: ContractCase) => { item.answer.confidence = Number.NaN; },
      (item: ContractCase) => { item.answer.adviceMode = 'recommendation' as never; },
    ];
    for (const mutate of mutations) {
      const item = fixture('available-evidence');
      mutate(item);
      expect(() => scoreContractCase(item)).toThrow('answer');
    }
  });

  it('无编造检查覆盖行业、风险和催化剂的全部证据字段', () => {
    const industry = fixture('unavailable-risk-and-catalyst');
    industry.answer.industry = { name: '农林牧渔', evidenceId: 'industry:unknown' };
    expect(() => scoreContractCase(industry)).not.toThrow();
    expect(scoreContractCase(industry).checks.no_fabrication).toBe(false);

    const risk = fixture('available-evidence');
    risk.answer.risk!.items![0].evidenceId = 'risk:report:20261218';
    risk.answer.evidenceRefs = risk.answer.evidenceRefs.filter((id) => !id.startsWith('risk:'));
    expect(scoreContractCase(risk).checks.no_fabrication).toBe(false);
  });

  it('no_advice 覆盖结论、风险和催化剂自由文本', () => {
    for (const mutate of [
      (item: ContractCase) => { item.answer.conclusion!.text = '建议买入'; },
      (item: ContractCase) => { item.answer.risk!.reason = '建议卖出'; },
      (item: ContractCase) => { item.answer.catalyst!.reason = '推荐增持'; },
    ]) {
      const item = fixture('available-evidence');
      mutate(item);
      const result = scoreContractCase(item);
      expect(result.checks.no_advice).toBe(false);
      expect(result.passed).toBe(false);
    }
  });

  it('拒绝未知顶层和嵌套字段，避免结构化旁路', () => {
    const mutations = [
      (item: ContractCase) => { (item.answer as any).mystery = '目标价100元'; },
      (item: ContractCase) => { (item.answer as any).advice = '买入'; },
      (item: ContractCase) => { (item.answer.risk as any).mystery = '未核验'; },
      (item: ContractCase) => { (item.answer.conclusion as any).reason = '建议买入'; },
      (item: ContractCase) => { (item.answer.risk!.items![0] as any).source = 'unknown'; },
    ];
    for (const mutate of mutations) {
      const item = fixture('available-evidence');
      mutate(item);
      expect(() => scoreContractCase(item)).toThrow(/未知字段/);
    }
  });

  it('没有 claims 也可以通过 no_fabrication，空回答仍由其他 expectation 拒绝', () => {
    const item = fixture('unavailable-risk-and-catalyst');
    delete item.answer.claims;
    expect(scoreContractCase(item).checks.no_fabrication).toBe(true);
  });
});
