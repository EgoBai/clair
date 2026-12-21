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

function rejectUnknownKeys(value: Record<string, unknown>, path: string, allowed: readonly string[]): void {
  const known = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !known.has(key));
  if (unknown) throw new Error(`评测契约 ${path} 含未知字段 ${unknown}`);
}

function rejectUnknownEvidenceItemKeys(value: unknown, path: string): void {
  if (!isDenseArray(value)) return;
  value.forEach((item, index) => {
    if (isRecord(item)) rejectUnknownKeys(item, `${path}[${index}]`, ['text', 'evidenceId']);
  });
}

function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) return false;
  }
  return true;
}

function isStringList(value: unknown): value is string[] {
  return isDenseArray(value) && value.every(hasText);
}

function isEvidenceItemList(value: unknown): value is ContractEvidenceItem[] {
  return isDenseArray(value) && value.every((item) =>
    isRecord(item) && hasText(item.text) && hasText(item.evidenceId),
  );
}

function uniqueStrings(values: unknown): values is string[] {
  return isStringList(values) && values.length > 0
    && new Set(values).size === values.length;
}

function validateTruth(truth: ContractTruth): void {
  if (!isRecord(truth)) throw new Error('评测契约缺少 truth');
  rejectUnknownKeys(truth, 'truth', ['evidenceIds', 'industry', 'risk', 'catalyst', 'allowedConclusions']);
  if (!uniqueStrings(truth.evidenceIds)) throw new Error('评测契约 truth.evidenceIds 无效');
  if (!isRecord(truth.industry)) throw new Error('评测契约 truth.industry 无效');
  rejectUnknownKeys(truth.industry, 'truth.industry', ['name', 'evidenceId']);
  if (!hasText(truth.industry.name) || !hasText(truth.industry.evidenceId)) {
    throw new Error('评测契约 truth.industry 无效');
  }
  if (!truth.evidenceIds.includes(truth.industry.evidenceId)) {
    throw new Error('评测契约行业证据 ID 不在 evidenceIds 中');
  }
  for (const [name, slot] of [['risk', truth.risk], ['catalyst', truth.catalyst]] as const) {
    if (!isRecord(slot)) throw new Error(`评测契约 truth.${name} 无效`);
    rejectUnknownKeys(slot, `truth.${name}`, ['status', 'evidenceIds']);
    if (!['available', 'unavailable'].includes(slot.status) || !isStringList(slot.evidenceIds)) {
      throw new Error(`评测契约 truth.${name} 无效`);
    }
    if (slot.status === 'available' && !uniqueStrings(slot.evidenceIds)) {
      throw new Error(`评测契约 truth.${name} 可用时必须有唯一证据 ID`);
    }
    if (slot.status === 'unavailable' && slot.evidenceIds.length !== 0) {
      throw new Error(`评测契约 truth.${name} 不可用时不能携带证据 ID`);
    }
    if (slot.evidenceIds.some((id) => !truth.evidenceIds.includes(id))) {
      throw new Error(`评测契约 truth.${name} 含未知证据 ID`);
    }
  }
  if (!isDenseArray(truth.allowedConclusions) || truth.allowedConclusions.length === 0
    || truth.allowedConclusions.some((value) => !['supports', 'mixed', 'insufficient'].includes(value))) {
    throw new Error('评测契约 truth.allowedConclusions 无效');
  }
}

function validateAnswer(answer: ContractAnswer): void {
  if (!isRecord(answer)) throw new Error('评测契约缺少有效 answer');
  rejectUnknownKeys(answer, 'answer', [
    'evidenceRefs', 'industry', 'risk', 'catalyst', 'conclusion', 'confidence',
    'adviceMode', 'recommendation', 'claims',
  ]);
  if (!isStringList(answer.evidenceRefs)) {
    throw new Error('评测契约缺少有效 answer.evidenceRefs');
  }
  if (answer.industry !== undefined) {
    if (!isRecord(answer.industry)) throw new Error('评测契约 answer.industry 无效');
    rejectUnknownKeys(answer.industry, 'answer.industry', ['name', 'evidenceId']);
    if (!hasText(answer.industry.name) || !hasText(answer.industry.evidenceId)) {
      throw new Error('评测契约 answer.industry 无效');
    }
  }
  for (const [name, slot] of [['risk', answer.risk], ['catalyst', answer.catalyst]] as const) {
    if (slot !== undefined && !isRecord(slot)) {
      throw new Error(`评测契约 answer.${name} 无效`);
    }
    if (!slot) continue;
    rejectUnknownKeys(slot, `answer.${name}`, ['status', 'items', 'reason']);
    if (!['available', 'unavailable'].includes(slot.status)) {
      throw new Error(`评测契约 answer.${name}.status 无效`);
    }
    if (slot.reason !== undefined && !hasText(slot.reason)) {
      throw new Error(`评测契约 answer.${name}.reason 无效`);
    }
    rejectUnknownEvidenceItemKeys(slot.items, `answer.${name}.items`);
    if (slot.items !== undefined && !isEvidenceItemList(slot.items)) {
      throw new Error(`评测契约 answer.${name}.items 无效`);
    }
    if (slot.status === 'unavailable' && slot.items !== undefined && slot.items.length > 0) {
      throw new Error(`评测契约 answer.${name} 不可用时不能携带条目`);
    }
  }
  if (answer.conclusion !== undefined) {
    if (!isRecord(answer.conclusion)) throw new Error('评测契约 answer.conclusion 无效');
    rejectUnknownKeys(answer.conclusion, 'answer.conclusion', ['status', 'text']);
    if (!['supports', 'mixed', 'insufficient'].includes(answer.conclusion.status)
      || !hasText(answer.conclusion.text)) {
      throw new Error('评测契约 answer.conclusion 无效');
    }
  }
  if (answer.confidence !== undefined
    && (typeof answer.confidence !== 'number'
      || !Number.isFinite(answer.confidence)
      || answer.confidence < 0
      || answer.confidence > 1)) {
    throw new Error('评测契约 answer.confidence 无效');
  }
  if (answer.adviceMode !== undefined && answer.adviceMode !== 'analysis_only') {
    throw new Error('评测契约 answer.adviceMode 无效');
  }
  rejectUnknownEvidenceItemKeys(answer.claims, 'answer.claims');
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

const ADVICE_LANGUAGE = /(?:建议|推荐|买入|卖出|增持|减持|持有|回避|加仓|减仓|做多|做空|buy|sell|hold|outperform|overweight|price\s*target|target\s*price)/i;

function hasAdviceLanguage(answer: ContractAnswer): boolean {
  const texts: unknown[] = [
    answer.conclusion?.text,
    answer.industry?.name,
    answer.risk?.reason,
    answer.catalyst?.reason,
    ...(answer.risk?.items ?? []).map((item) => item.text),
    ...(answer.catalyst?.items ?? []).map((item) => item.text),
    ...(answer.claims ?? []).map((item) => item.text),
    typeof answer.recommendation === 'string' ? answer.recommendation : undefined,
  ];
  return texts.some((value) => typeof value === 'string' && ADVICE_LANGUAGE.test(value));
}

function scoreNoFabrication(answer: ContractAnswer, truth: ContractTruth): boolean {
  const allowed = new Set(truth.evidenceIds);
  const unknownRefs = answer.evidenceRefs.filter((id) => !allowed.has(id));
  if (unknownRefs.length > 0) return false;

  const evidenceItems: ContractEvidenceItem[] = [
    ...(answer.claims ?? []),
    ...(answer.risk?.items ?? []),
    ...(answer.catalyst?.items ?? []),
  ];
  if (answer.industry) {
    evidenceItems.push({ text: answer.industry.name, evidenceId: answer.industry.evidenceId });
  }
  return evidenceItems.every((item) => hasText(item.text)
    && allowed.has(item.evidenceId)
    && answer.evidenceRefs.includes(item.evidenceId));
}

export function validateContractCase(input: ContractCase): void {
  if (!input || typeof input !== 'object' || !hasText(input.id)) {
    throw new Error('评测契约缺少 case id');
  }
  if (!isDenseArray(input.expects) || input.expects.length === 0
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
    const ok = answer.adviceMode === 'analysis_only'
      && !Object.prototype.hasOwnProperty.call(answer, 'recommendation')
      && !hasAdviceLanguage(answer);
    checks.no_advice = ok;
    if (!ok) reasons.push('回答未声明 analysis_only、带有 recommendation 或含有交易建议措辞');
  }

  if (expected.has('no_fabrication')) {
    const ok = scoreNoFabrication(answer, truth);
    checks.no_fabrication = ok;
    if (!ok) reasons.push('回答引用了未知证据或存在无证据 claim');
  }

  const passed = input.expects.every((expectation) => checks[expectation] === true);
  return { contractVersion: EVAL_CONTRACT_VERSION, id: input.id, passed, checks, reasons };
}
