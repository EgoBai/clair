import { describe, expect, it } from 'vitest';
import { noteExcerpt, splitNoteParagraphs } from '../utils/noteParagraphs';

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
