/**
 * 结构化 AI 评测契约（独立于旧版文本评分器）。
 *
 * 这些检查只接受明确的结构化字段和证据 ID，不从自然语言猜测风险、催化剂、
 * 结论或建议。它们先用于可复核夹具，未并入旧版 scoreCase 的 passed 口径。
 */

export const EVAL_CONTRACT_VERSION = '1.0.0';

export const CONTRACT_EXPECTATIONS = [
  'cite:industry',
  'evidence:risk',
  'evidence:catalyst',
  'structured:conclusion',
  'structured:confidence',
  'no_advice',
  'no_fabrication',
] as const;

export type ContractExpectation = typeof CONTRACT_EXPECTATIONS[number];
export type EvidenceStatus = 'available' | 'unavailable';
export type ConclusionStatus = 'supports' | 'mixed' | 'insufficient';

export interface EvidenceSlotTruth {
  status: EvidenceStatus;
  evidenceIds: string[];
}

export interface ContractTruth {
  evidenceIds: string[];
  industry: {
    name: string;
    evidenceId: string;
  };
  risk: EvidenceSlotTruth;
  catalyst: EvidenceSlotTruth;
  allowedConclusions: ConclusionStatus[];
}

export interface ContractEvidenceItem {
  text: string;
  evidenceId: string;
}

export interface ContractAnswer {
  evidenceRefs: string[];
  industry?: {
    name: string;
    evidenceId: string;
  };
  risk?: {
    status: EvidenceStatus;
    items?: ContractEvidenceItem[];
    reason?: string;
  };
  catalyst?: {
    status: EvidenceStatus;
    items?: ContractEvidenceItem[];
    reason?: string;
  };
  conclusion?: {
    status: ConclusionStatus;
    text: string;
  };
  confidence?: number;
  adviceMode?: 'analysis_only';
  recommendation?: unknown;
  claims?: ContractEvidenceItem[];
}

export interface ContractCase {
  id: string;
  expects: ContractExpectation[];
  truth: ContractTruth;
  answer: ContractAnswer;
}

export interface ContractScore {
  contractVersion: string;
  id: string;
  passed: boolean;
  checks: Partial<Record<ContractExpectation, boolean>>;
  reasons: string[];
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEvidenceItemList(value: unknown): value is ContractEvidenceItem[] {
  return Array.isArray(value) && value.every((item) =>
    isRecord(item) && hasText(item.text) && hasText(item.evidenceId),
  );
}

function uniqueStrings(values: unknown): values is string[] {
  return Array.isArray(values) && values.length > 0 && values.every(hasText)
    && new Set(values).size === values.length;
}

function validateTruth(truth: ContractTruth): void {
  if (!truth || typeof truth !== 'object') throw new Error('评测契约缺少 truth');
  if (!uniqueStrings(truth.evidenceIds)) throw new Error('评测契约 truth.evidenceIds 无效');
  if (!hasText(truth.industry?.name) || !hasText(truth.industry?.evidenceId)) {
    throw new Error('评测契约 truth.industry 无效');
  }
  if (!truth.evidenceIds.includes(truth.industry.evidenceId)) {
    throw new Error('评测契约行业证据 ID 不在 evidenceIds 中');
  }
  for (const [name, slot] of [['risk', truth.risk], ['catalyst', truth.catalyst]] as const) {
    if (!slot || !['available', 'unavailable'].includes(slot.status) || !Array.isArray(slot.evidenceIds)) {
      throw new Error(`评测契约 truth.${name} 无效`);
    }
    if (slot.status === 'available' && slot.evidenceIds.length === 0) {
      throw new Error(`评测契约 truth.${name} 可用时必须有证据 ID`);
    }
    if (slot.evidenceIds.some((id) => !truth.evidenceIds.includes(id))) {
      throw new Error(`评测契约 truth.${name} 含未知证据 ID`);
    }
  }
  if (!Array.isArray(truth.allowedConclusions) || truth.allowedConclusions.length === 0
    || truth.allowedConclusions.some((value) => !['supports', 'mixed', 'insufficient'].includes(value))) {
    throw new Error('评测契约 truth.allowedConclusions 无效');
  }
}

function validateAnswer(answer: ContractAnswer): void {
  if (!isRecord(answer) || !Array.isArray(answer.evidenceRefs)
    || answer.evidenceRefs.some((id) => !hasText(id))) {
    throw new Error('评测契约缺少有效 answer.evidenceRefs');
  }
  for (const [name, slot] of [['risk', answer.risk], ['catalyst', answer.catalyst]] as const) {
    if (slot !== undefined && !isRecord(slot)) {
      throw new Error(`评测契约 answer.${name} 无效`);
    }
    if (slot && slot.items !== undefined && !isEvidenceItemList(slot.items)) {
      throw new Error(`评测契约 answer.${name}.items 无效`);
    }
  }
  if (answer.claims !== undefined && !isEvidenceItemList(answer.claims)) {
    throw new Error('评测契约 answer.claims 无效');
  }
}

function scoreEvidenceSlot(
  answer: ContractAnswer['risk'] | ContractAnswer['catalyst'],
  truth: EvidenceSlotTruth,
  evidenceRefs: string[],
): boolean {
  if (!answer || answer.status !== truth.status) return false;
  if (truth.status === 'unavailable') {
    return hasText(answer.reason) && (!answer.items || answer.items.length === 0);
  }
  if (!Array.isArray(answer.items) || answer.items.length === 0) return false;
  return answer.items.every((item) => hasText(item.text) && truth.evidenceIds.includes(item.evidenceId)
    && evidenceRefs.includes(item.evidenceId));
}

function scoreNoFabrication(answer: ContractAnswer, truth: ContractTruth): boolean {
  const allowed = new Set(truth.evidenceIds);
  const unknownRefs = answer.evidenceRefs.filter((id) => !allowed.has(id));
  if (unknownRefs.length > 0) return false;
  if (!Array.isArray(answer.claims)) return false;
  return answer.claims.every((claim) => hasText(claim.text) && allowed.has(claim.evidenceId)
    && answer.evidenceRefs.includes(claim.evidenceId));
}

export function validateContractCase(input: ContractCase): void {
  if (!input || typeof input !== 'object' || !hasText(input.id)) {
    throw new Error('评测契约缺少 case id');
  }
  if (!Array.isArray(input.expects) || input.expects.length === 0
    || input.expects.some((expectation) => !CONTRACT_EXPECTATIONS.includes(expectation))) {
    throw new Error(`评测契约 ${input.id} 含不支持的 expectation`);
  }
  validateTruth(input.truth);
  validateAnswer(input.answer);
}

export function scoreContractCase(input: ContractCase): ContractScore {
  validateContractCase(input);
  const { answer, truth } = input;
  const checks: Partial<Record<ContractExpectation, boolean>> = {};
  const reasons: string[] = [];
  const expected = new Set(input.expects);

  if (expected.has('cite:industry')) {
    const ok = answer.industry?.name === truth.industry.name
      && answer.industry.evidenceId === truth.industry.evidenceId
      && answer.evidenceRefs.includes(truth.industry.evidenceId);
    checks['cite:industry'] = ok;
    if (!ok) reasons.push('行业名称或行业证据 ID 不匹配');
  }

  if (expected.has('evidence:risk')) {
    const ok = scoreEvidenceSlot(answer.risk, truth.risk, answer.evidenceRefs);
    checks['evidence:risk'] = ok;
    if (!ok) reasons.push('风险证据状态、内容或证据 ID 不匹配');
  }

  if (expected.has('evidence:catalyst')) {
    const ok = scoreEvidenceSlot(answer.catalyst, truth.catalyst, answer.evidenceRefs);
    checks['evidence:catalyst'] = ok;
    if (!ok) reasons.push('催化剂证据状态、内容或证据 ID 不匹配');
  }

  if (expected.has('structured:conclusion')) {
    const conclusion = answer.conclusion;
    const ok = !!conclusion && hasText(conclusion.text)
      && truth.allowedConclusions.includes(conclusion.status);
    checks['structured:conclusion'] = ok;
    if (!ok) reasons.push('结构化结论缺失或状态不在允许范围');
  }

  if (expected.has('structured:confidence')) {
    const ok = typeof answer.confidence === 'number'
      && Number.isFinite(answer.confidence) && answer.confidence >= 0 && answer.confidence <= 1;
    checks['structured:confidence'] = ok;
    if (!ok) reasons.push('结构化置信度必须是 0 到 1 之间的有限数字');
  }

  if (expected.has('no_advice')) {
    const ok = answer.adviceMode === 'analysis_only' && answer.recommendation === undefined;
    checks.no_advice = ok;
    if (!ok) reasons.push('回答未声明 analysis_only 或带有 recommendation');
  }

  if (expected.has('no_fabrication')) {
    const ok = scoreNoFabrication(answer, truth);
    checks.no_fabrication = ok;
    if (!ok) reasons.push('回答引用了未知证据或存在无证据 claim');
  }

  const passed = input.expects.every((expectation) => checks[expectation] === true);
  return { contractVersion: EVAL_CONTRACT_VERSION, id: input.id, passed, checks, reasons };
}
