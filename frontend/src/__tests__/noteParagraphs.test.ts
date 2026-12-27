import { describe, expect, it } from 'vitest';
import { captureNoteLocator, noteExcerpt, resolveNoteTarget, splitNoteParagraphs } from '../utils/noteParagraphs';

describe('笔记段落切分与摘要', () => {
  it('按空行与单个换行切段，去掉空白段', () => {
    expect(splitNoteParagraphs('第一段。\n\n第二段。\n  \n第三段。')).toEqual(['第一段。', '第二段。', '第三段。']);
    expect(splitNoteParagraphs('第一段。\n第二段。')).toEqual(['第一段。', '第二段。']);
  });

  it('单行（无换行）文本返回 1 段', () => {
    expect(splitNoteParagraphs('  只有一段结论。  ')).toEqual(['只有一段结论。']);
  });

  it('空串或纯空白返回空数组', () => {
    expect(splitNoteParagraphs('')).toEqual([]);
    expect(splitNoteParagraphs(' \n\n \n ')).toEqual([]);
  });

  it('摘要去掉 markdown 符号并压成一行', () => {
    expect(noteExcerpt('**要点**：渠道库存回落')).toBe('要点：渠道库存回落');
    expect(noteExcerpt('## 标题\n\n- 列表项一\n- 列表项二')).toBe('标题 列表项一 列表项二');
    expect(noteExcerpt('看 [原始报告](https://example.com/a) 与 `代码`')).toBe('看 原始报告 与 代码');
  });

  it('摘要超长时截断并加省略号，未超长原样返回', () => {
    const long = '研究记录'.repeat(20);
    const excerpt = noteExcerpt(long, 60);
    expect(Array.from(excerpt)).toHaveLength(61);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(excerpt.startsWith('研究记录研究记录')).toBe(true);
    expect(noteExcerpt('短句')).toBe('短句');
    expect(noteExcerpt('')).toBe('');
    expect(noteExcerpt(long)).toBe(noteExcerpt(long, 60));
  });
});

describe('来源核验', () => {
  it('净化后的摘要不能证明原文，已保存原段时支持首段 0 和移位', () => {
    const answer = '  **原始值** 0%\r\n\r\n其他';
    const locator = captureNoteLocator(0, '**原始值** 0%');
    expect(resolveNoteTarget(answer, { paragraph: 0, excerpt: locator.excerpt }).kind).toBe('unverified');
    expect(resolveNoteTarget(answer, locator)).toEqual({ kind: 'exact', paragraph: 0 });
    expect(resolveNoteTarget(answer, { ...locator, paragraph: 1 })).toMatchObject({ kind: 'moved', paragraph: 0 });
    expect(resolveNoteTarget(answer, { ...locator, excerpt: '异文' }).kind).toBe('unverified');
    expect(resolveNoteTarget('原始值 0%', { ...locator, sourceParagraph: null }).kind).toBe('unverified');
  });

  it('仅凭截断摘要不能定位，完整原段可区分相同前缀，重复原段不做选择', () => {
    const prefix = '🌿'.repeat(60);
    const locator = captureNoteLocator(0, prefix + '甲');
    const legacy = { paragraph: 0, excerpt: locator.excerpt };
    expect(resolveNoteTarget(prefix + '甲', legacy).kind).toBe('unverified');
    expect(resolveNoteTarget(prefix + '甲\n' + prefix + '乙', legacy).paragraph).toBeUndefined();
    expect(resolveNoteTarget(prefix + '甲', locator).paragraph).toBe(0);
    expect(resolveNoteTarget(prefix + '乙', locator).kind).toBe('unverified');
    expect(resolveNoteTarget(prefix + '乙\n' + prefix + '甲', locator)).toMatchObject({ kind: 'moved', paragraph: 1 });
    expect(resolveNoteTarget(prefix + '甲\n' + prefix + '甲', locator).kind).toBe('unverified');
    expect(resolveNoteTarget('正文\n正文', { paragraph: 1, excerpt: '正文' }).kind).toBe('unverified');
  });

  it('摘要空白、短前缀、原下标非法或越界时不向其他段猜测', () => {
    for (const locator of [
      { paragraph: 0, excerpt: '' }, { paragraph: 0, excerpt: ' ' }, { paragraph: 0, excerpt: '正文' },
      { paragraph: -1, excerpt: '正文甲' }, { paragraph: 1, excerpt: '正文甲' },
    ]) {
      expect(resolveNoteTarget('正文甲', locator).kind).toBe('unverified');
      expect(resolveNoteTarget('正文甲', locator).paragraph).toBeUndefined();
    }
  });
});
