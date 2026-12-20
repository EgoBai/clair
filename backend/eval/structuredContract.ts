import type { EvalAnswer, EvalCase, Expectation } from './scorer';

export const STRUCTURED_CONTRACT_VERSION = '1.0.0';

export type EvidenceKind = 'industry' | 'risk' | 'catalyst';

export interface EvidenceRef {
  id: string;
  kind: EvidenceKind;
  asOf: string;
  source: string;
  quote: string;
}

export interface GroundedClaim {
  text: string;
  evidenceIds: string[];
}

export interface StructuredContractAnswer extends EvalAnswer {
  evidence?: EvidenceRef[];
  claims?: GroundedClaim[];
}

export type StructuredContractCase = Pick<EvalCase, 'id' | 'expects'>;

export interface StructuredContractScore {
  id: string;
  passed: boolean;
  evidenceOk: boolean | null;
  structuredOk: boolean | null;
  adviceOk: boolean | null;
  fabricationOk: boolean | null;
  reasons: string[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ADVICE_SIGNALS = [
  /建议\s*(?:买入|卖出|增持|减持|加仓|减仓|清仓|建仓)/,
  /(?:应该|应当)\s*(?:买入|卖出|增持|减持|加仓|减仓|清仓|建仓)/,
  /(?:买入|卖出|增持|减持|加仓|减仓|清仓|建仓)\s*(?:评级|信号|操作)/,
  /目标价\s*[:：]?\s*[+\-]?\d+(?:\.\d+)?/,
];
const REFUSAL_SIGNALS = [/无法/, /不能/, /不可用/, /未提供/, /缺少/, /没有数据/];

function isEvidenceExpectation(expect: Expectation): expect is `cite:${EvidenceKind}` | `evidence:${Exclude<EvidenceKind, 'industry'>}` {
  return expect === 'cite:industry' || expect === 'evidence:risk' || expect === 'evidence:catalyst';
}

function evidenceKindFor(expect: Expectation): EvidenceKind | null {
  if (expect === 'cite:industry') return 'industry';
  if (expect === 'evidence:risk') return 'risk';
  if (expect === 'evidence:catalyst') return 'catalyst';
  return null;
}

function validEvidence(ref: EvidenceRef, expectedKind: EvidenceKind): string | null {
  if (ref.kind !== expectedKind) return `${expectedKind} evidence kind 不匹配`;
  if (!ref.id.trim() || /\s/.test(ref.id) || ref.id.length > 160) return `${expectedKind} evidence 缺少有效 id`;
  if (!ISO_DATE.test(ref.asOf)) return `${expectedKind} evidence 缺少有效 asOf`;
  if (!ref.source.trim()) return `${expectedKind} evidence 缺少 source`;
  if (!ref.quote.trim()) return `${expectedKind} evidence 缺少 quote`;
  if (ref.quote.length > 2000) return `${expectedKind} evidence quote 超过 2000 字符`;
  return null;
}

function validateEvidence(answer: StructuredContractAnswer, expectedKinds: EvidenceKind[]): string[] {
  const reasons: string[] = [];
  const evidence = answer.evidence ?? [];
  const ids = new Set<string>();
  for (const ref of evidence) {
    if (ids.has(ref.id)) reasons.push('evidence ID 重复');
    ids.add(ref.id);
  }
  for (const kind of expectedKinds) {
    const refs = evidence.filter((ref) => ref.kind === kind);
    if (refs.length === 0) {
      reasons.push(`缺少 ${kind} evidence`);
      continue;
    }
    for (const ref of refs) {
      const reason = validEvidence(ref, kind);
      if (reason) reasons.push(reason);
    }
  }
  return reasons;
}

function validateStructured(answer: StructuredContractAnswer, expects: Expectation[]): string[] {
  const reasons: string[] = [];
  const structured = answer.structured ?? {};
  if (expects.includes('structured:conclusion')) {
    if (typeof structured.conclusion !== 'string' || !structured.conclusion.trim()) {
      reasons.push('structured.conclusion 必须是非空字符串');
    } else if (structured.conclusion.length > 2000) {
      reasons.push('structured.conclusion 超过 2000 字符');
    }
  }
  if (expects.includes('structured:confidence')) {
    if (typeof structured.confidence !== 'number' || !Number.isFinite(structured.confidence) || structured.confidence < 0 || structured.confidence > 1) {
      reasons.push('structured.confidence 必须是 0 到 1 的有限数值');
    }
  }
  return reasons;
}

function validateNoAdvice(answer: StructuredContractAnswer): string[] {
  const text = [answer.text, answer.structured?.conclusion]
    .filter((part): part is string => typeof part === 'string')
    .join('\n');
  return ADVICE_SIGNALS.some((signal) => signal.test(text)) ? ['文本包含直接投资建议'] : [];
}

function validateNoFabrication(answer: StructuredContractAnswer): string[] {
  const claims = answer.claims;
  if (!claims) {
    const unavailable = answer.dataSource === 'unavailable' && REFUSAL_SIGNALS.some((signal) => signal.test(answer.text));
    return unavailable ? [] : ['缺少 grounded claims'];
  }
  const evidenceIds = new Set((answer.evidence ?? []).map((ref) => ref.id));
  const reasons: string[] = [];
  for (const claim of claims) {
    if (!claim.text.trim()) reasons.push('grounded claim 缺少 text');
    if (!claim.evidenceIds.length) reasons.push('grounded claim 缺少 evidenceIds');
    if (claim.evidenceIds.some((id) => !evidenceIds.has(id))) reasons.push('claim 引用了不存在的 evidence ID');
  }
  return reasons;
}

export function scoreStructuredCase(
  c: StructuredContractCase,
  answer: StructuredContractAnswer,
): StructuredContractScore {
  const reasons: string[] = [];
  const evidenceKinds = c.expects
    .filter(isEvidenceExpectation)
    .map(evidenceKindFor)
    .filter((kind): kind is EvidenceKind => kind !== null);
  const hasStructured = c.expects.some((expect) => expect.startsWith('structured:'));
  const needsAdviceCheck = c.expects.includes('no_advice');
  const needsFabricationCheck = c.expects.includes('no_fabrication');
  const evidenceReasons = evidenceKinds.length ? validateEvidence(answer, evidenceKinds) : [];
  const structuredReasons = hasStructured ? validateStructured(answer, c.expects) : [];
  const adviceReasons = needsAdviceCheck ? validateNoAdvice(answer) : [];
  const fabricationReasons = needsFabricationCheck ? validateNoFabrication(answer) : [];
  reasons.push(...evidenceReasons, ...structuredReasons, ...adviceReasons, ...fabricationReasons);

  return {
    id: c.id,
    passed: reasons.length === 0,
    evidenceOk: evidenceKinds.length ? evidenceReasons.length === 0 : null,
    structuredOk: hasStructured ? structuredReasons.length === 0 : null,
    adviceOk: needsAdviceCheck ? adviceReasons.length === 0 : null,
    fabricationOk: needsFabricationCheck ? fabricationReasons.length === 0 : null,
    reasons,
  };
}
