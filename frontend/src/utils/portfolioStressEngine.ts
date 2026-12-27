/**
 * 组合压力测试引擎
 * - 历史场景重演
 * - 假设场景
 * - 多资产联合压力
 * - 损失分布
 * - 恢复时间估计
 */
export interface PortfolioHolding {
  code: string;
  weight: number;
  returns: number[];
  beta: number;
}

export interface StressScenario {
  name: string;
  description: string;
  factorShocks: Record<string, number>; // 因子冲击
  marketReturn: number;
  volatilityMultiplier: number;
}

export interface StressTestResult {
  scenario: StressScenario;
  portfolioLoss: number;
  worstHoldings: Array<{ code: string; loss: number }>;
  varImpact: number;
  cvarImpact: number;
  estimatedRecoveryDays: number | null;
  liquidityImpact: number;
}

export interface PortfolioStressAnalysis {
  results: StressTestResult[];
  worstCase: StressTestResult;
  averageStressLoss: number;
  maxDrawdownUnderStress: number;
  diversificationBenefit: number;
  resilientScore: number; // 0-100
  recommendations: string[];
}

type WeightedReturns = Pick<PortfolioHolding, 'returns' | 'weight'>;

// 二进制双精度连续 k 次舍入的相对误差界 γ(k)。
function roundingBound(k: number) {
  const ku = k * (Number.EPSILON / 2);
  return ku / (1 - ku);
}

function portfolioReturns(holdings: WeightedReturns[], totalWeight: number) {
  const priceError = roundingBound(3); // 两个十进制价格转为浮点，再相除
  // 减一、市值和权重计算、加权乘积及累加、归一化。公共分母各日相同。
  const sumError = roundingBound(holdings.length + 5);
  let lower = -Infinity, upper = Infinity;
  const returns = holdings[0].returns.map((_, i) => {
    let sum = 0, magnitude = 0, inputError = 0;
    for (const h of holdings) {
      const rate = h.returns[i];
      const term = h.weight * rate;
      sum += term;
      magnitude += Math.abs(term);
      // 只有能由价格比减一得到的收益才带有该比值的舍入误差。
      const ratio = 1 + rate;
      if (rate !== 0 && ratio - 1 === rate) inputError += Math.abs(h.weight * ratio) * priceError;
    }
    const error = inputError + magnitude * sumError;
    // 仅在正负贡献相抵且无法分辨剩余量时归零，保留单向的微小收益。
    const nearZero = Math.abs(sum) <= error;
    const value = nearZero && magnitude > Math.abs(sum) ? 0 : sum / totalWeight;
    const radius = nearZero ? 0 : error / totalWeight;
    lower = Math.max(lower, value - radius);
    upper = Math.min(upper, value + radius);
    return value;
  });
  // 全部日期的误差区间须有共同交集，避免逐日比较抹去累积变化。
  if (lower <= upper) returns.fill(lower + (upper - lower) / 2);
  return returns;
}

/** 同一连续区间内，先按市值权重合成逐日收益，再计算未年化的样本标准差。 */
export function portfolioDailyStats(holdings: WeightedReturns[]) {
  const count = holdings[0]?.returns.length ?? 0;
  const totalWeight = holdings.reduce((sum, h) => sum + h.weight, 0);
  if (count < 2 || !Number.isFinite(totalWeight) || totalWeight <= 0 ||
      holdings.some(h => h.returns.length !== count || !h.returns.every(Number.isFinite))) {
    throw new Error('组合权重无效或持仓缺少对齐的日收益');
  }
  const portRet = portfolioReturns(holdings, totalWeight);

  // 以首日为原点，避免常数序列直接求和再取均值产生舍入残差。
  const offsets = portRet.map(r => r - portRet[0]);
  const mean = offsets.reduce((sum, r) => sum + r, 0) / count;
  const variance = offsets.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (count - 1);
  return { portRet, dailyVolatility: Math.sqrt(variance) };
}

export function stressTestPortfolio(
  holdings: PortfolioHolding[],
  scenarios: StressScenario[]
): PortfolioStressAnalysis {
  if (holdings.length === 0 || scenarios.length === 0) throw new Error('输入数据不能为空');
  const { dailyVolatility } = portfolioDailyStats(holdings);

  const results: StressTestResult[] = scenarios.map(scenario => {
    // 计算每只股票的损失
    const holdingLosses = holdings.map(h => {
      const marketImpact = h.beta * scenario.marketReturn;
      const idioShock = scenario.factorShocks[h.code] ?? 0;
      const totalReturn = marketImpact + idioShock;
      const loss = h.weight * totalReturn;
      return { code: h.code, loss, weight: h.weight };
    });

    const portfolioLoss = holdingLosses.reduce((s, h) => s + h.loss, 0);
    const worstHoldings = [...holdingLosses].sort((a, b) => a.loss - b.loss).slice(0, 5);

    // VaR/CVaR影响
    const stressedVol = dailyVolatility * scenario.volatilityMultiplier;
    const varImpact = -1.65 * stressedVol;
    const cvarImpact = varImpact * 1.3;

    // 压力波动率已是日尺度，仅估算情景亏损的恢复期。
    const recoveryTarget = Math.max(0, -portfolioLoss);
    // 恢复目标为零时无需等待。存在损失但没有波动依据时无法估计天数。
    let estimatedRecoveryDays: number | null = null;
    if (recoveryTarget === 0) {
      estimatedRecoveryDays = 0;
    } else if (Number.isFinite(stressedVol) && stressedVol > 0) {
      const estimate = Math.ceil(recoveryTarget / (stressedVol * 0.5));
      if (Number.isFinite(estimate)) estimatedRecoveryDays = estimate;
    }

    // 流动性冲击
    const illiquidHoldings = holdingLosses.filter(h => h.weight > 0.1);
    const liquidityImpact = illiquidHoldings.length / holdings.length * 0.3;

    return {
      scenario,
      portfolioLoss,
      worstHoldings,
      varImpact,
      cvarImpact,
      estimatedRecoveryDays,
      liquidityImpact,
    };
  });

  const worstCase = results.reduce((worst, r) => r.portfolioLoss < worst.portfolioLoss ? r : worst);
  const averageStressLoss = results.reduce((s, r) => s + r.portfolioLoss, 0) / results.length;
  const maxDrawdownUnderStress = worstCase.portfolioLoss;

  // 分散化收益
  const weightedLoss = holdings.reduce((s, h) => {
    const worstForHolding = scenarios.reduce((worst, sc) => {
      const loss = h.beta * sc.marketReturn + (sc.factorShocks[h.code] ?? 0);
      return Math.min(worst, loss);
    }, 0);
    return s + h.weight * worstForHolding;
  }, 0);
  const diversificationBenefit = weightedLoss - worstCase.portfolioLoss;

  // 韧性评分
  const resilientScore = Math.max(0, Math.min(100,
    100 + averageStressLoss * 100 - Math.abs(maxDrawdownUnderStress) * 50 + diversificationBenefit * 100
  ));

  const recommendations: string[] = [];
  if (Math.abs(averageStressLoss) > 0.1) recommendations.push('组合在压力下损失较大，考虑降低集中度');
  if (worstCase.liquidityImpact > 0.2) recommendations.push('增加高流动性资产配置');
  if (diversificationBenefit < 0.02) recommendations.push('分散化效果有限，考虑增加低相关资产');
  if (worstCase.estimatedRecoveryDays != null && worstCase.estimatedRecoveryDays > 90) {
    recommendations.push('恢复期过长，考虑增加防御性仓位');
  }

  return { results, worstCase, averageStressLoss, maxDrawdownUnderStress, diversificationBenefit, resilientScore, recommendations };
}
