// @vitest-environment jsdom
/**
 * N2-5 诚实渲染回归测试（FactorLabPage / MacroHubPage / IndustryMapPage）：
 * 1. FactorLabPage：缺失财务/价格因子不得填 0 冒充 +0.000 / 0% / 非单调 / 待观察；
 *    合成因子不得把缺失因子按 0 计入均值。
 * 2. MacroHubPage：ETF 列表 totalAssets 全部缺失时总规模不得显示 ¥0.00亿（应为 null）；
 *    部分缺失时须保留有效计数以便诚实标注。
 * 3. IndustryMapPage：hotSectors 排序时缺失 score 不得混作 0 分排在正常低分前，
 *    必须沉底；合法 0 分仍排在 null 前面。
 */

import { describe, expect, it } from 'vitest';
import { buildFactorOverview } from '../pages/FactorLabPage';
import { summarizeEtfAssets } from '../pages/MacroHubPage';
import { sortHotSectors } from '../pages/IndustryMapPage';

describe('N2-5 · FactorLabPage 缺失因子不伪造 0', () => {
  it('空样本因子返回 null 指标并沉底，合法样本因子保留数值', () => {
    const sample = [
      { date: '2026-12-01', ticker: 'A', factorValue: 1, forwardReturn: 0.01 },
      { date: '2026-12-01', ticker: 'B', factorValue: 2, forwardReturn: 0.02 },
      { date: '2026-12-01', ticker: 'C', factorValue: 3, forwardReturn: 0.03 },
      { date: '2026-12-01', ticker: 'D', factorValue: 4, forwardReturn: 0.04 },
      { date: '2026-12-01', ticker: 'E', factorValue: 5, forwardReturn: 0.05 },
      { date: '2026-12-01', ticker: 'F', factorValue: 6, forwardReturn: 0.06 },
      { date: '2026-12-01', ticker: 'G', factorValue: 7, forwardReturn: 0.07 },
      { date: '2026-12-01', ticker: 'H', factorValue: 8, forwardReturn: 0.08 },
      { date: '2026-12-01', ticker: 'I', factorValue: 9, forwardReturn: 0.09 },
      { date: '2026-12-01', ticker: 'J', factorValue: 10, forwardReturn: 0.10 },
    ];
    const rows = buildFactorOverview({ REV1M: sample });
    const rev = rows.find((r) => r.key === 'REV1M')!;
    const roe = rows.find((r) => r.key === 'ROE')!;
    expect(rev.ic).not.toBeNull();
    expect(roe.ic).toBeNull();
    expect(roe.rankIC).toBeNull();
    expect(roe.icir).toBeNull();
    expect(roe.positiveRate).toBeNull();
    expect(roe.longShort).toBeNull();
    expect(roe.monotonic).toBeNull();
    expect(roe.valid).toBeNull();
    expect(rows[0].key).toBe('REV1M');
  });
});

describe('N2-5 · MacroHubPage ETF 总规模不伪造 0', () => {
  it('全部缺 totalAssets 时 total 为 null；部分缺失返回有效计数；合法 0 保留', () => {
    expect(summarizeEtfAssets([{ totalAssets: null }, { totalAssets: undefined }])).toEqual({
      total: null,
      validCount: 0,
      totalCount: 2,
    });
    expect(summarizeEtfAssets([{ totalAssets: 12.5 }, { totalAssets: null }])).toEqual({
      total: 12.5,
      validCount: 1,
      totalCount: 2,
    });
    expect(summarizeEtfAssets([{ totalAssets: 0 }])).toEqual({
      total: 0,
      validCount: 1,
      totalCount: 1,
    });
  });
});

describe('N2-5 · IndustryMapPage 板块排序缺失 score 沉底', () => {
  it('null score 排在合法 0 分和正分之后', () => {
    const sorted = sortHotSectors([
      { industry: '缺分板块', score: null },
      { industry: '零分板块', score: 0 },
      { industry: '高分板块', score: 80 },
    ]);
    expect(sorted.map((s) => s.industry)).toEqual(['高分板块', '零分板块', '缺分板块']);
  });
});
