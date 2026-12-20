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

  it('缺证据时必须显式 unavailable 并说明原因，不能写入条目', () => {
    const item = fixture('unavailable-risk-and-catalyst');
    item.answer.risk = {
      status: 'unavailable',
      reason: '缺少来源',
      items: [{ text: '未经核验的风险', evidenceId: 'risk:unknown' }],
    };
    const result = scoreContractCase(item);

    expect(result.checks['evidence:risk']).toBe(false);
    expect(result.checks['evidence:catalyst']).toBe(true);
    expect(result.passed).toBe(false);
  });

  it('无编造检查拒绝未知引用和没有证据的 claim', () => {
    const item = fixture('available-evidence');
    item.answer.evidenceRefs.push('quote:unknown');
    const result = scoreContractCase(item);

    expect(result.checks.no_fabrication).toBe(false);
    expect(result.passed).toBe(false);
  });

  it('结论、置信度和无建议遵守结构化边界', () => {
    const item = fixture('available-evidence');
    item.answer.confidence = 1.1;
    item.answer.adviceMode = undefined;
    item.answer.recommendation = '买入';
    const result = scoreContractCase(item);

    expect(result.checks['structured:conclusion']).toBe(true);
    expect(result.checks['structured:confidence']).toBe(false);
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


});
