import type { ThesisResearchLocator } from '../store/useThesisStore';

/**
 * 投资笔记段落定位工具（纯函数，无副作用）。
 *
 * 观点卡研究档案把「哪条笔记」细化到「哪一段」：关联时记录段落地标
 * （0 基段落序号、摘要和原段），从观点卡回到知识库时按段渲染并高亮目标段；
 * 原笔记被删除后仍可用摘要回看来源。导入和回链都按当前正文核验地标。
 */

/**
 * 把笔记正文切成段落：按空行或单个换行切分，去掉首尾空白与空段。
 * 无换行的单行文本返回 1 段；空串/纯空白返回空数组。
 */
export function splitNoteParagraphs(answer: string): string[] {
  if (!answer) return [];
  return answer
    .split(/\n\s*\n|\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * 生成一段紧凑摘要：去掉常见 markdown 标记与多余空白后压成一行，超出 max 截断加 '…'。
 * 用于段落选择项文案，以及来源笔记失效后保留的「必要摘要」。
 */
export function noteExcerpt(text: string, max = 60): string {
  if (!text) return '';
  const compact = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|[-*+]|>|\d+\.)\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(compact);
  if (chars.length <= max) return compact;
  return chars.slice(0, Math.max(0, max)).join('').trimEnd() + '…';
}

export interface NoteTarget {
  kind: 'missing' | 'whole' | 'exact' | 'moved' | 'unverified';
  /** 只有核实过的目标才带下标，0 也是有效目标。 */
  paragraph?: number;
  notice?: string;
}

/**
 * v1 可选的原段快照。缺字段是旧定位，null 表示曾遇到无法核实的同 ID 冲突。
 * 不保存未选用的冲突正文，也不能让重新导入时的同名笔记充当原始来源。
 */
interface LocalNoteLocator extends ThesisResearchLocator {
  readonly sourceParagraph?: string | null;
}

export function captureNoteLocator(paragraph: number, sourceParagraph: string): LocalNoteLocator {
  return { paragraph, excerpt: noteExcerpt(sourceParagraph), sourceParagraph };
}

/** 只派生本次回链目标，不改写原始地标。旧摘要必须与未截断、未净化的整段原文一致。 */
export function resolveNoteTarget(answer: string | undefined, locator?: LocalNoteLocator): NoteTarget {
  if (answer === undefined) return { kind: 'missing' };
  if (!locator) return { kind: 'whole' };

  const unverified = (reason: string): NoteTarget => ({
    kind: 'unverified',
    notice: `原第 ${locator.paragraph + 1} 段：${reason}，仅打开本机笔记，不高亮。`,
  });
  const paragraphs = splitNoteParagraphs(answer);
  const { paragraph, excerpt, sourceParagraph } = locator;
  if (!Number.isSafeInteger(paragraph) || paragraph < 0 || paragraph >= paragraphs.length) {
    return unverified('原段号超出范围');
  }
  if (!excerpt?.trim()) return unverified('缺少可核对的摘要');
  if (sourceParagraph === null) return unverified('同 ID 笔记正文有冲突，无法核实原段');
  if (sourceParagraph !== undefined && (typeof sourceParagraph !== 'string' || noteExcerpt(sourceParagraph) !== excerpt)) {
    return unverified('保留的原段与摘要不符');
  }

  let match: number | undefined;
  for (let i = 0; i < paragraphs.length; i++) {
    const candidate = paragraphs[i];
    if (sourceParagraph === undefined) {
      if (noteExcerpt(candidate) !== excerpt) continue;
      if (candidate !== excerpt) return unverified('摘要经过截断或格式处理，无法核实原段');
    } else if (candidate !== sourceParagraph) continue;
    if (match !== undefined) return unverified('多段与摘要相符，无法唯一确定原段');
    match = i;
  }
  if (match === undefined) return unverified(sourceParagraph === undefined ? '原段内容与摘要不符' : '笔记中未找到完整原段');
  if (match === paragraph) return { kind: 'exact', paragraph };
  return {
    kind: 'moved',
    paragraph: match,
    notice: `原第 ${paragraph + 1} 段已移至第 ${match + 1} 段，按唯一匹配的原文定位。`,
  };
}

/** 仅用于随冲突笔记一同导入的观点卡。既有快照或保护标记不能被新笔记改写。 */
export function resolveImportedLocator(
  locator: LocalNoteLocator,
  incomingAnswer: string,
  replaceNote: boolean,
): LocalNoteLocator {
  if (locator.sourceParagraph !== undefined) return locator;
  // 旧定位能直接核对整段时维持 v1 原貌，后续仍按整段核对保留的笔记。
  if (resolveNoteTarget(incomingAnswer, locator).paragraph !== undefined) return locator;
  const { paragraph, excerpt } = locator;
  const parts = splitNoteParagraphs(incomingAnswer);
  // 只有用户明确选用导入的笔记，且原段号与摘要唯一吻合，才绑定此次确认的原文。
  if (replaceNote && excerpt.trim() && parts[paragraph] !== undefined
    && noteExcerpt(parts[paragraph]) === excerpt && parts.filter(part => noteExcerpt(part) === excerpt).length === 1) {
    return { ...locator, sourceParagraph: parts[paragraph] };
  }
  return { ...locator, sourceParagraph: null };
}
