/**
 * 市场情绪仪表盘 —— 首页右侧卡片
 *
 * 职责边界（2026-11-20 首页去重）：
 * 「市场宽度」卡片已经展示涨跌家数、涨跌停、成交额等原始事实；本卡片**不重复**这些数字，
 * 只负责给出情绪总分与三项归因（涨跌比 / 涨跌停 / 平均涨跌各贡献多少），
 * 让用户能核验分数是怎么来的。一屏内同组数据出现两次会让人误以为存在两套口径。
 *
 * 情绪分口径参考同花顺市场情绪指标；平均涨跌缺失时该项不参与计算并在界面明示。
 */

import React, { useMemo } from 'react';
import { Card, Tag } from 'antd';
import {
  ThunderboltOutlined, SmileOutlined, FrownOutlined, MehOutlined,
} from '@ant-design/icons';

interface SentimentProps {
  riseCount: number;
  fallCount: number;
  flatCount: number;
  limitUp: number;
  limitDown: number;
  totalTurnover: number;
  /** 平均涨跌幅（%）。缺失时不要用 0 冒充，情绪分不计入该项 */
  avgChangePercent?: number;
  avgTurnoverRate?: number;
}

/**
 * 情绪分的三项贡献明细。
 *
 * 为什么单独拆出来：首页「市场宽度」区块已经展示了涨跌家数、涨跌停、成交额，
 * 若本卡片再抄一遍原始数字，用户会在一屏内看到同样的涨跌分布条和指标格两次。
 * 本卡片的独有职责是**解释这个分数怎么算出来的**，故只呈现分项贡献值。
 */
interface SentimentBreakdown {
  available: boolean;
  ratioScore: number;
  limitScore: number;
  changeScore: number;
  hasAvgChange: boolean;
}

/** 只取算分真正需要的字段——避免为了凑类型而传 0 顶替未使用的值 */
type SentimentScoreInput = Pick<
  SentimentProps, 'riseCount' | 'fallCount' | 'flatCount' | 'limitUp' | 'limitDown' | 'avgChangePercent'
>;

function calcSentimentBreakdown(props: SentimentScoreInput): SentimentBreakdown {
  const { riseCount, fallCount, limitUp, limitDown, avgChangePercent } = props;
  const total = riseCount + fallCount + (props.flatCount || 0);
  if (total === 0) {
    return { available: false, ratioScore: 0, limitScore: 0, changeScore: 0, hasAvgChange: false };
  }

  // 涨跌比分数 (-30 ~ 30)
  const ratioScore = ((riseCount - fallCount) / total) * 30;
  // 涨停/跌停分数 (-20 ~ 20)
  const limitScore = ((limitUp - limitDown) / Math.max(total, 1)) * 200;
  // 平均涨跌幅分数 (-30 ~ 30)；缺失时该项按 0 计入总分，但界面必须显性说明未计入
  const hasAvgChange = typeof avgChangePercent === 'number' && Number.isFinite(avgChangePercent);
  const changeScore = hasAvgChange ? Math.max(-30, Math.min(30, avgChangePercent * 6)) : 0;

  return { available: true, ratioScore, limitScore, changeScore, hasAvgChange };
}

/** 分项贡献值格式化：保留 1 位小数并带符号，避免原始整数与总分混淆 */
const fmtContribution = (v: number): string => `${v > 0 ? '+' : ''}${v.toFixed(1)}`;

function getSentimentInfo(score: number): { label: string; color: string; icon: React.ReactNode } {
  // 情绪档位只用主题令牌：旧 #fa8c16/#faad14/#1890ff/#722ed1/#2f54eb 在亮/暗下总有一侧不达 AA
  if (score >= 60) return { label: '极度乐观', color: 'var(--color-up)', icon: <SmileOutlined /> };
  if (score >= 30) return { label: '偏乐观', color: 'var(--color-warning)', icon: <SmileOutlined /> };
  if (score >= 10) return { label: '温和乐观', color: 'var(--color-warning)', icon: <MehOutlined /> };
  if (score >= -10) return { label: '中性', color: 'var(--text-secondary)', icon: <MehOutlined /> };
  if (score >= -30) return { label: '温和悲观', color: 'var(--accent-solid)', icon: <MehOutlined /> };
  if (score >= -60) return { label: '偏悲观', color: 'var(--accent-solid)', icon: <FrownOutlined /> };
  return { label: '极度悲观', color: 'var(--color-down)', icon: <FrownOutlined /> };
}

const MarketSentiment = React.memo(function MarketSentiment({
  riseCount,
  fallCount,
  flatCount = 0,
  limitUp,
  limitDown,
  // totalTurnover / avgTurnoverRate 保留在接口里兼容既有调用方，但不再渲染——
  // 成交额已由「市场宽度」区块呈现，此处重复会造成一屏两套口径的错觉。
  avgChangePercent,
}: SentimentProps) {
  const breakdown = useMemo(() => calcSentimentBreakdown({
    riseCount, fallCount, flatCount, limitUp, limitDown, avgChangePercent,
  }), [riseCount, fallCount, flatCount, limitUp, limitDown, avgChangePercent]);

  const score = breakdown.available
    ? Math.round(Math.max(-100, Math.min(100,
      breakdown.ratioScore + breakdown.limitScore + breakdown.changeScore)))
    : 0;
  const sentiment = getSentimentInfo(score);

  return (
    <Card
      title={
        <span>
          <ThunderboltOutlined style={{ marginRight: 8 }} />
          市场情绪
        </span>
      }
      size="small"
    >
      {/* 情绪分数 */}
      <div style={{ textAlign: 'center', marginBottom: 16 }}>
        <div style={{ fontSize: 40, fontWeight: 700, color: sentiment.color, lineHeight: 1.2 }}>
          {score}
        </div>
        <Tag
          icon={sentiment.icon}
          style={{
            marginTop: 4,
            fontSize: 14,
            color: sentiment.color,
            background: 'transparent',
            borderColor: sentiment.color,
          }}
        >
          {sentiment.label}
        </Tag>
      </div>

      {/*
        情绪归因 —— 不复述「市场宽度」已有的涨跌分布条、涨跌家数、涨跌停、成交额。
        一屏内同一组数字出现两次会让用户以为是两套独立口径；本卡片只解释分数构成。
      */}
      <div data-testid="sentiment-breakdown" style={{ marginTop: 4 }}>
        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
          情绪分构成
        </div>
        {[
          { label: '涨跌比', value: breakdown.ratioScore, hint: '上限 ±30' },
          { label: '涨跌停', value: breakdown.limitScore, hint: '上限 ±20' },
          {
            label: '平均涨跌',
            value: breakdown.changeScore,
            hint: breakdown.hasAvgChange ? '上限 ±30' : '缺失，未计入',
          },
        ].map((item) => (
          <div key={item.label} style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '7px 0', borderBottom: '1px solid var(--border-default)',
          }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              {item.label}
              <span style={{ marginLeft: 6, fontSize: 10, opacity: 0.7 }}>{item.hint}</span>
            </span>
            <span style={{
              fontSize: 14, fontWeight: 700, fontFamily: 'monospace',
              color: item.value > 0 ? 'var(--color-up)'
                : item.value < 0 ? 'var(--color-down)' : 'var(--text-tertiary)',
            }}>
              {item.hint === '缺失，未计入' ? '—' : fmtContribution(item.value)}
            </span>
          </div>
        ))}
        <div style={{ marginTop: 8, fontSize: 10, color: 'var(--text-tertiary)', lineHeight: 1.5 }}>
          三项加权求和后截断至 [-100, 100]，得到上方情绪分。
        </div>
      </div>
    </Card>
  );
});

export default MarketSentiment;
