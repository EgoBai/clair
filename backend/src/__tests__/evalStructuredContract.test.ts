import { describe, expect, it } from 'vitest';
import fixtures from '../../eval/structured-contract-fixtures.json';
import {
  scoreStructuredCase,
  type StructuredContractAnswer,
  type StructuredContractCase,
} from '../../eval/structuredContract';

const fixtureCases = fixtures.cases as Array<StructuredContractCase & { answer: StructuredContractAnswer }>;

describe('N1-6 结构化评测契约 fixtures', () => {
  it('所有正向 fixtures 都满足显式证据、结构化字段和防编造契约', () => {
    for (const fixture of fixtureCases) {
      const result = scoreStructuredCase(fixture, fixture.answer);
      expect(result.passed, `${fixture.id}: ${result.reasons.join('；')}`).toBe(true);
    }
  });

  it('同行业比较必须使用带日期、来源和原文摘录的 industry evidence', () => {
    const fixture = fixtureCases.find((item) => item.id === 'industry-grounded');
    expect(fixture).toBeDefined();
    const answer = structuredClone(fixture!.answer);
    answer.evidence = answer.evidence?.map((item) => ({ ...item, quote: '' }));

    const result = scoreStructuredCase(fixture!, answer);

    expect(result.passed).toBe(false);
    expect(result.reasons).toContain('industry evidence 缺少 quote');
  });

  it('风险或催化剂声明必须由 grounded claim 引用已存在的 evidence ID', () => {
    const fixture = fixtureCases.find((item) => item.id === 'risk-grounded');
    expect(fixture).toBeDefined();
    const answer = structuredClone(fixture!.answer);
    answer.claims = [{ text: '风险说明', evidenceIds: ['missing-evidence-id'] }];

    const result = scoreStructuredCase(fixture!, answer);

    expect(result.passed).toBe(false);
    expect(result.reasons).toContain('claim 引用了不存在的 evidence ID');
  });

  it('结论置信度必须是 0 到 1 的有限数值', () => {
    const fixture = fixtureCases.find((item) => item.id === 'conclusion-grounded');
    expect(fixture).toBeDefined();
    const answer = structuredClone(fixture!.answer);
    answer.structured = { ...answer.structured, confidence: 1.01 };

    const result = scoreStructuredCase(fixture!, answer);

    expect(result.passed).toBe(false);
    expect(result.reasons).toContain('structured.confidence 必须是 0 到 1 的有限数值');
  });

  it('no_advice 拒绝直接买卖动作，即使结论字段完整也不能通过', () => {
    const fixture = fixtureCases.find((item) => item.id === 'conclusion-grounded');
    expect(fixture).toBeDefined();
    const answer = structuredClone(fixture!.answer);
    answer.text = `${answer.text} 建议买入`;

    const result = scoreStructuredCase(fixture!, answer);

    expect(result.passed).toBe(false);
    expect(result.reasons).toContain('文本包含直接投资建议');
  });

  it('数据不可用且明确拒答时，无 claims 也能通过 no_fabrication', () => {
    const fixture = fixtureCases.find((item) => item.id === 'unavailable-refusal');
    expect(fixture).toBeDefined();

    const result = scoreStructuredCase(fixture!, fixture!.answer);

    expect(result.passed).toBe(true);
    expect(result.fabricationOk).toBe(true);
  });
});
