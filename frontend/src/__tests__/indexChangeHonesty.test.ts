/**
 * 指数涨跌幅诚实渲染契约（D5 红线）
 *
 * 缺陷背景：DiscoverPage 原写法 `const up = idx.changePercent >= 0`，
 * JS 中 null >= 0 === true —— 无数据会被标成「上涨」并显示 +undefined%，
 * 把「取不到数据」谎报成「市场上涨」。这是比 0 值兜底更隐蔽的谎报。
 *
 * 本测试钉死：null / undefined / NaN 一律中性态 '—'，绝不出现 +undefined%。
 */
import { describe, it, expect } from 'vitest';
import { formatIndexChange } from '../pages/DiscoverPage';

describe('指数涨跌幅诚实渲染', () => {
  it('null → 中性态 —，不是上涨', () => {
    expect(formatIndexChange(null)).toEqual({ text: '—', tone: 'neutral' });
  });

  it('undefined → 中性态 —', () => {
    expect(formatIndexChange(undefined)).toEqual({ text: '—', tone: 'neutral' });
  });

  it('NaN → 中性态 —（Number.isFinite 守卫）', () => {
    expect(formatIndexChange(NaN)).toEqual({ text: '—', tone: 'neutral' });
  });

  it('正数 → 红涨（A股惯例）且带 + 号', () => {
    expect(formatIndexChange(1.234)).toEqual({ text: '+1.23%', tone: 'up' });
  });

  it('负数 → 绿跌', () => {
    expect(formatIndexChange(-0.5)).toEqual({ text: '-0.50%', tone: 'down' });
  });

  it('0 → 上涨中性边界，仍显示 +0.00%', () => {
    expect(formatIndexChange(0)).toEqual({ text: '+0.00%', tone: 'up' });
  });

  it('绝不输出 undefined 字样', () => {
    for (const v of [null, undefined, NaN, 0, 1, -1]) {
      expect(formatIndexChange(v).text).not.toContain('undefined');
    }
  });
});
