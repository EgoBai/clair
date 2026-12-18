/**
 * 投资笔记段落定位工具（纯函数，无副作用）。
 *
 * 观点卡研究档案把「哪条笔记」细化到「哪一段」：关联时记录段落地标
 * （0 基段落序号 + 摘要），从观点卡回到知识库时按段渲染并高亮目标段；
 * 原笔记被删除后仍可用摘要回看来源。这里只做文本切分与摘要压缩。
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
