/**
 * AI 选股推荐 API
 * 参考同花顺i问财智能选股
 */

import { Router, Request, Response } from 'express';
import { queryCache } from '../utils/queryCache';
import { validateParams, schemas } from '../middleware/validation';
import { asyncHandler, sendHonest } from '../utils/apiResponse';

import { aiTiming } from '../middleware/aiTiming';
import { buildRealDiagnosis } from '../services/aiDiagnosisEngine';

const router = Router();

// F12/A-07: AI 接口耗时日志（端点/状态/耗时/首字节）
router.use(aiTiming);

// AI 个股诊断（诚实数据版：评分来自真实行情/财务，无真实数据则标注 unavailable，绝不随机伪造）
// dataSource 由 buildRealDiagnosis 的行级结论派生，保证顶层与行级一致。
router.get('/ai/diagnose/:symbol', validateParams(schemas.stockSymbol), asyncHandler(async (req: Request, res: Response) => {
  const { symbol } = req.params;

  const cacheKey = `ai:diagnose:${symbol}`;
  const diagnosis = await queryCache.query(
    cacheKey,
    () => buildRealDiagnosis(symbol),
    600000
  );

  sendHonest(res, diagnosis.dataSource, diagnosis as unknown as Record<string, unknown>);
}));

// 智能预警优化建议
// 诚实红线：本路由为**静态预警规则模板**，不含任何真实行情数值，故置 unavailable。
router.get('/ai/alert-suggestions', asyncHandler(async (_req: Request, res: Response) => {
  const cacheKey = 'ai:alert-suggestions';
  const suggestions = await queryCache.query(
    cacheKey,
    () => ({
      suggestions: [
        {
          type: 'price_breakout',
          title: '价格突破预警',
          description: '当股票突破关键阻力位/支撑位时提醒',
          priority: 'high',
          stocks: ['600519', '300750', '002594'],
          condition: '收盘价突破20日最高价',
        },
        {
          type: 'volume_surge',
          title: '放量预警',
          description: '成交量异常放大，可能有重大事件',
          priority: 'high',
          stocks: ['688256', '002230'],
          condition: '成交量>5日均量的2倍',
        },
        {
          type: 'technical_signal',
          title: '技术信号预警',
          description: 'MACD金叉/死叉、KDJ超买超卖等',
          priority: 'medium',
          stocks: ['601012', '002714'],
          condition: 'MACD金叉+KDJ<20',
        },
        {
          type: 'capital_flow',
          title: '资金异动预警',
          description: '主力资金大幅流入/流出',
          priority: 'medium',
          stocks: ['300059', '688111'],
          condition: '主力净流入>1亿元',
        },
        {
          type: 'earnings',
          title: '财报预警',
          description: '业绩预告/快报/正式报告发布',
          priority: 'low',
          stocks: [],
          condition: '财报发布前3天提醒',
        },
      ],
      autoOptimized: true,
      explanation: '基于您的自选股和近期市场特征，AI自动推荐以上预警规则',
      updatedAt: new Date().toISOString(),
    }),
    600000
  );

  sendHonest(res, 'unavailable', {
    ...suggestions,
    message: '本端点返回的是静态预警规则模板，不含真实行情数据',
  });
}));

export default router;
