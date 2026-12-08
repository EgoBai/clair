/**
 * MarketSentiment 组件测试
 * @vitest-environment jsdom
 *
 * 契约（2026-11-20 首页去重）：
 * - 本卡片只解释情绪分怎么算出来（三项归因），不复述「市场宽度」已有的
 *   涨跌分布条 / 涨跌家数 / 涨停跌停原始数 / 成交额。
 * - 一屏内同一组数字出现两次会让用户误以为是两套独立口径，故去重是硬要求。
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import MarketSentiment from '../../components/Market/MarketSentiment';

describe('MarketSentiment', () => {
  const defaultProps = {
    riseCount: 2800,
    fallCount: 1800,
    flatCount: 400,
    limitUp: 45,
    limitDown: 12,
    totalTurnover: 1200000000000,
    avgChangePercent: 1.25,
  };

  it('渲染情绪卡片', () => {
    render(<MarketSentiment {...defaultProps} />);
    expect(screen.getByText('市场情绪')).toBeDefined();
  });

  it('显示计算出的情绪分', () => {
    render(<MarketSentiment {...defaultProps} />);
    // 6.0 + 1.3 + 7.5 ≈ 14.8 → 15
    expect(screen.getByText('15')).toBeDefined();
  });

  it('展示情绪分构成三项，而不是复述市场宽度的原始数据', () => {
    render(<MarketSentiment {...defaultProps} />);
    expect(screen.getByTestId('sentiment-breakdown')).toBeDefined();
    expect(screen.getByText('涨跌比')).toBeDefined();
    expect(screen.getByText('涨跌停')).toBeDefined();
    expect(screen.getByText('平均涨跌')).toBeDefined();
    // 每项的分值带符号和一位小数，与原始整数区分
    expect(screen.getByText('+6.0')).toBeDefined();
  });

  it('去重：不再渲染涨跌分布条、涨跌家数与成交额', () => {
    render(<MarketSentiment {...defaultProps} />);
    expect(screen.queryByText('涨跌分布')).toBeNull();
    expect(screen.queryByText('成交额')).toBeNull();
    expect(screen.queryByText('2800')).toBeNull();
    expect(screen.queryByText('1800')).toBeNull();
    // 涨停/跌停原始数归市场宽度卡片展示，这里只显示其贡献分
    expect(screen.queryByText('45')).toBeNull();
    expect(screen.queryByText('12')).toBeNull();
  });

  it('平均涨跌缺失时显示「—」并标注未计入，不用 0.00 冒充', () => {
    render(
      <MarketSentiment
        riseCount={1000}
        fallCount={800}
        flatCount={0}
        limitUp={5}
        limitDown={5}
        totalTurnover={500000000000}
      />
    );
    expect(screen.getByText('平均涨跌')).toBeDefined();
    expect(screen.getByText('—')).toBeDefined();
    expect(screen.getByText('缺失，未计入')).toBeDefined();
    expect(document.body.textContent).not.toContain('0.00%');
  });

  it('平均涨跌为负时归因分为负', () => {
    render(<MarketSentiment {...defaultProps} avgChangePercent={-0.75} />);
    expect(screen.getByText('-4.5')).toBeDefined(); // -0.75 * 6
  });

  it('极端看涨得出「极度乐观」', () => {
    render(
      <MarketSentiment
        riseCount={4500} fallCount={300} flatCount={200}
        limitUp={200} limitDown={2} totalTurnover={2000000000000}
        avgChangePercent={5.0}
      />
    );
    expect(screen.getByText('极度乐观')).toBeDefined();
  });

  it('极端看跌得出「极度悲观」', () => {
    render(
      <MarketSentiment
        riseCount={300} fallCount={4500} flatCount={200}
        limitUp={2} limitDown={200} totalTurnover={800000000000}
        avgChangePercent={-5.0}
      />
    );
    expect(screen.getByText('极度悲观')).toBeDefined();
  });

  it('中性样本仍渲染完整卡片', () => {
    render(
      <MarketSentiment
        riseCount={2500} fallCount={2500} flatCount={0}
        limitUp={10} limitDown={10} totalTurnover={1000000000000}
        avgChangePercent={0}
      />
    );
    expect(screen.getByText('市场情绪')).toBeDefined();
    expect(screen.getByTestId('sentiment-breakdown')).toBeDefined();
  });

  it('零标的时不编造分数构成', () => {
    render(
      <MarketSentiment
        riseCount={0} fallCount={0} flatCount={0}
        limitUp={0} limitDown={0} totalTurnover={0}
        avgChangePercent={0}
      />
    );
    expect(screen.getByText('市场情绪')).toBeDefined();
    expect(screen.getByText('0')).toBeDefined();
  });
});
