/**
 * API 调用封装
 * 统一管理所有后端API请求，支持缓存、重试、错误处理
 */

import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import logger from '../utils/logger';
import { normalizeDataSource } from '../utils/aiDataAvailability';
import { API_BASE_URL as AXIOS_BASE_URL } from '../config/apiBase';
import { classifyAxiosError, normalizeApiPath, recordNotDeployed } from './apiGateway';
import { getAuthToken, handleUnauthorized, accountStorageKey } from '../utils/authToken';
import {
  type ApiResponse,
  type StockWithQuote,
  type MarketSummary,
  type DailyQuote,
  type IndustryPerformance,
  type StockSearchParams,
  type QuoteParams,
  type PaginatedData,
  type MarginOverview,
  type TopTraderOverview,
  type SeatRankEntry,
  type MarginRankEntry,
  type MarginTradingData,
  type DataCategory,
  type DataFreshness,
  CACHE_TTL,
} from '../../../shared/types';

// Re-export shared types for consumers
export type {
  ApiResponse,
  StockWithQuote,
  MarketSummary,
  DailyQuote,
  IndustryPerformance,
  StockSearchParams,
  QuoteParams,
  PaginatedData,
  DataCategory,
  DataFreshness,
} from '../../../shared/types';
export { CACHE_TTL } from '../../../shared/types';

// ==================== 缓存层 ====================

interface CacheEntry<T> {
  data: T;
  timestamp: number;
  ttl: number;
  category: DataCategory;
}

class ApiCache {
  private cache = new Map<string, CacheEntry<any>>();
  private defaultTTL = CACHE_TTL.default;
  private maxSize = 200;

  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > entry.ttl) {
      this.cache.delete(key);
      return null;
    }
    return entry.data;
  }

  /** 带元信息的缓存获取 — 供 freshness indicator 使用 */
  getWithMeta<T>(key: string): { data: T; meta: DataFreshness } | null {
    const entry = this.cache.get(key) as CacheEntry<T> | undefined;
    if (!entry) return null;
    const age = Date.now() - entry.timestamp;
    if (age > entry.ttl) {
      this.cache.delete(key);
      return null;
    }
    return {
      data: entry.data,
      meta: {
        updatedAt: new Date(entry.timestamp).toISOString(),
        category: entry.category,
        remainingTTL: entry.ttl - age,
        fromCache: true,
      },
    };
  }

  set<T>(key: string, data: T, ttl?: number, category: DataCategory = 'default'): void {
    if (this.cache.size >= this.maxSize) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(key, {
      data,
      timestamp: Date.now(),
      ttl: ttl ?? this.defaultTTL,
      category,
    });
  }

  /** 获取指定 key 的缓存时间戳（毫秒） */
  getTimestamp(key: string): number | null {
    const entry = this.cache.get(key);
    return entry ? entry.timestamp : null;
  }

  invalidate(pattern?: string): void {
    if (!pattern) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.includes(pattern)) {
        this.cache.delete(key);
      }
    }
  }

  cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (now - entry.timestamp > entry.ttl) {
        this.cache.delete(key);
      }
    }
  }

  getStats() {
    return { size: this.cache.size, maxSize: this.maxSize };
  }
}

const cache = new ApiCache();

/**
 * 财报与解禁在 Express 的 data 层、Worker 的信封层都可能声明来源。
 * 任一层的限制优先。缺省一层兼容旧信封，两层都没有时无法确认真实性。
 */
export function reportCoverage(...marks: unknown[]) {
  const declared = marks.filter(source => source !== undefined);
  if (!declared.length) return 'unmarked';
  if (declared.some(source => typeof source === 'string' && source.trim().toLowerCase() === 'stale')) {
    return 'stale';
  }
  const sources = declared.map(normalizeDataSource);
  if (sources.includes('unavailable')) return 'unavailable';
  if (sources.includes('unknown')) return 'unknown';
  return sources.includes('partial') ? 'partial' : 'real';
}

// ==================== API 配置 ====================

/**
 * axios baseURL 来自单一真源 config/apiBase.ts（内部读 VITE_API_BASE）。
 * 不要再引入 `VITE_API_BASE_URL` 这类同义异名变量——历史上正是它与
 * `VITE_API_BASE` 指同一件事却各自解析，切后端时只改一个会导致
 * 「fetch 走新后端、axios 走老后端，页面一半新一半旧且不报错」。
 */
const API_BASE_URL = AXIOS_BASE_URL;
const REQUEST_TIMEOUT = 15000;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY = 1000; // 1秒基础延迟

/** 判断错误是否可重试（网络错误或5xx服务器错误） */
function isRetryableError(error: unknown): boolean {
  if (axios.isAxiosError(error)) {
    if (!error.response) return true; // 网络错误（无响应）
    const status = error.response.status;
    return status >= 500 || status === 429;
  }
  return false;
}

/** 指数退避延迟 */
function retryDelay(attempt: number): number {
  return RETRY_BASE_DELAY * Math.pow(2, attempt);
}

class ApiService {
  private client: AxiosInstance;
  private retryCount = new Map<string, number>(); // 跟踪每个URL的重试次数
  private authToken: string | null = null;

  /** 设置认证token，供authService在登录/刷新后调用 */
  setAuthToken(token: string | null): void {
    if (token !== this.authToken) cache.invalidate();
    this.authToken = token;
  }

  constructor() {
    // 启动即从 localStorage 同步令牌：页面刷新后 axios 请求同样自动带 Authorization，
    // 不再依赖调用方记得调用 setAuthToken（登录/登出/刷新仍会显式同步）。
    this.authToken = getAuthToken();
    this.client = axios.create({
      baseURL: API_BASE_URL,
      timeout: REQUEST_TIMEOUT,
      headers: { 'Content-Type': 'application/json' },
    });

    // 请求拦截器 - 添加请求ID、时间戳 + 自动注入认证token
    this.client.interceptors.request.use(
      (config) => {
        (config as AxiosRequestConfig & { __startTime?: number }).__startTime = Date.now();
        this.setAuthToken(getAuthToken());
        if (this.authToken) {
          config.headers.Authorization = `Bearer ${this.authToken}`;
        }
        return config;
      },
      (error) => { throw error; },
      { synchronous: true }
    );

    // 响应拦截器 - 统一错误处理 + 性能日志
    this.client.interceptors.response.use(
      (response: AxiosResponse<ApiResponse>) => {
        const sent = response.config.headers.Authorization;
        const current = getAuthToken();
        if (sent !== (current ? `Bearer ${current}` : undefined)) {
          return Promise.reject(new DOMException('会话已切换', 'AbortError'));
        }
        const cfg = response.config as AxiosRequestConfig & { __startTime?: number };
        const duration = Date.now() - (cfg.__startTime || 0);
        if (duration > 2000) {
          logger.warn(`[API] 慢请求: ${response.config.url} (${duration}ms)`);
        }

        if (!response.data.success) {
          // Worker 的 unavailable() 返回 HTTP 200。继续 reject，保留判别信息，
          // 不把占位 data 交给正常消费方，也不把已确认的缺数当成可重试的网络故障。
          const body = response.data as ApiResponse & { dataSource?: unknown; message?: unknown; notes?: unknown };
          if (body.success === false && [body.dataSource, body.data?.dataSource].includes('unavailable')) {
            const notes = [body.message, body.error, body.data?.message, body.data?.notes, body.notes]
              .filter((note): note is string => typeof note === 'string' && !!note.trim());
            const reason = [...new Set(notes)].join('。') || '暂无可用数据';
            return Promise.reject(Object.assign(new Error(reason), {
              __clairApiStatus: {
                kind: 'unavailable', reason, httpStatus: response.status,
                endpoint: normalizeApiPath(response.config.url),
              },
            }));
          }
          const errorMsg = response.data.error || '请求失败';
          logger.error(`[API] 业务错误: ${errorMsg}`);
          return Promise.reject(new Error(errorMsg));
        }
        return response;
      },
      (error) => {
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        const url = axios.isAxiosError(error) ? error.config?.url : undefined;

        if (status === 412 || status === 428) {
          return Promise.reject(new Error('资料版本已变化或缺失，请保留编辑内容，重新读取后核对'));
        }
        if (status === 429) {
          logger.warn(`[API] 限流: ${url}`);
        } else if (status === 401) {
          // 401：令牌缺失/过期 → 清除本地失效令牌并交由统一出口处理
          // （运行时 main.tsx 注册的 handler 负责跳登录页；单测中无 handler，仅清 token）。
          // 登录/注册/刷新端点不走 axios，因此无需豁免判断。
          const current = getAuthToken();
          if (error.config?.headers?.Authorization !== (current ? `Bearer ${current}` : undefined)) {
            return Promise.reject(error);
          }
          this.setAuthToken(null);
          handleUnauthorized();
        } else if (status != null && status >= 500) {
          logger.error(`[API] 服务器错误: ${status} ${url}`);
        } else if (axios.isAxiosError(error) && !error.response) {
          logger.error(`[API] 网络错误: ${url}`);
        }

        // 把「端点未部署 / 数据不可得 / 请求失败」的判别结论挂在错误对象上。
        //
        // 为什么需要它：axios 默认把 4xx/5xx 全部 reject 成同一个 AxiosError，
        // 页面 catch 到之后只能看到 `Request failed with status code 404`，
        // 于是 404（端点没挂载）与 500（服务异常）在 UI 上变成了同一句话。
        // 判别规则在 utils/apiStatus.ts，这里只负责把它贴到错误上供上层消费。
        const apiStatus = classifyAxiosError(error);
        if (apiStatus && apiStatus.kind !== 'ok') {
          if (apiStatus.kind === 'not-deployed' && url) {
            recordNotDeployed(url, apiStatus.httpStatus ?? 404, apiStatus.reason);
          }
          (error as unknown as Record<string, unknown>).__clairApiStatus = {
            ...apiStatus,
            endpoint: normalizeApiPath(url),
          };
        }

        return Promise.reject(error);
      }
    );
  }

  /**
   * 带指数退避的重试请求
   */
  private async retryRequest<T>(
    requestFn: () => Promise<T>,
    url: string,
    maxRetries: number = MAX_RETRIES
  ): Promise<T> {
    const originalToken = getAuthToken();
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        if (getAuthToken() !== originalToken) throw new DOMException('会话已切换', 'AbortError');
        return await requestFn();
      } catch (error: unknown) {
        lastError = error;
        if (attempt < maxRetries && isRetryableError(error)) {
          const delay = retryDelay(attempt);
          logger.warn(
            `[API] 请求失败，${delay}ms后重试 (${attempt + 1}/${maxRetries}): ${url}`
          );
          await new Promise(resolve => setTimeout(resolve, delay));
        } else {
          break;
        }
      }
    }
    throw lastError;
  }

  /**
   * 带缓存的GET请求（自动重试网络错误和5xx）
   * @param url - 请求路径
   * @param params - 查询参数
   * @param category - 数据类别（决定 TTL 和 freshness label）
   */
  private async cachedGet<T>(
    url: string,
    params: object | undefined,
    category: DataCategory = 'default',
  ): Promise<ApiResponse<T>> {
    const ttl = CACHE_TTL[category];
    const cacheKey = accountStorageKey(`${url}?${JSON.stringify(params || {})}`);

    // 检查缓存
    const cached = cache.getWithMeta<ApiResponse<T>>(cacheKey);
    if (cached) return cached.data;

    // 发起请求
    const response = await this.retryRequest(
      () => this.client.get<ApiResponse<T>>(url, { params }),
      url
    );
    const result = response.data;

    // 写入缓存 + 注入元信息
    cache.set(cacheKey, result, ttl, category);
    result._cacheMeta = {
      updatedAt: new Date().toISOString(),
      category,
      remainingTTL: ttl,
      fromCache: false,
    };

    return result;
  }

  // ==================== 股票相关 ====================

  async getStocks(params: StockSearchParams = {}): Promise<ApiResponse<PaginatedData<StockWithQuote>>> {
    return this.cachedGet('/stocks', params, 'default');
  }

  async getStock(symbol: string): Promise<ApiResponse<StockWithQuote>> {
    return this.cachedGet(`/stocks/${symbol}`, undefined, 'quote');
  }

  async getStockQuotes(symbol: string, params: QuoteParams = {}): Promise<ApiResponse<{ stock: StockWithQuote; quotes: DailyQuote[] }>> {
    return this.cachedGet(`/stocks/${symbol}/quotes`, params, 'quote');
  }

  async getLatestQuote(symbol: string): Promise<ApiResponse<StockWithQuote>> {
    return this.cachedGet(`/stocks/${symbol}/latest`, undefined, 'quote');
  }

  async batchGetQuotes(symbols: string[]): Promise<ApiResponse<{ stocks: StockWithQuote[]; count: number }>> {
    const response = await this.client.post('/stocks/batch/quotes', { symbols });
    return response.data;
  }

  // ==================== 市场数据 ====================

  async getMarketSummary(date?: string): Promise<ApiResponse<MarketSummary>> {
    return this.cachedGet('/market/summary', date ? { date } : undefined, 'market');
  }

  async getIndustryPerformance(date?: string): Promise<ApiResponse<{ date: string; industries: IndustryPerformance[] }>> {
    return this.cachedGet('/market/industries', date ? { date } : undefined, 'market');
  }

  async getTopGainers(date?: string, limit: number = 10): Promise<ApiResponse<{ date: string; topGainers: StockWithQuote[] }>> {
    const params: Record<string, unknown> = { limit };
    if (date) params.date = date;
    return this.cachedGet('/market/top-gainers', params, 'default');
  }

  async getTopLosers(date?: string, limit: number = 10): Promise<ApiResponse<{ date: string; topLosers: StockWithQuote[] }>> {
    const params: Record<string, unknown> = { limit };
    if (date) params.date = date;
    return this.cachedGet('/market/top-losers', params, 'default');
  }

  async getTopTurnover(date?: string, limit: number = 10): Promise<ApiResponse<{ date: string; topTurnover: StockWithQuote[] }>> {
    const params: Record<string, unknown> = { limit };
    if (date) params.date = date;
    return this.cachedGet('/market/top-turnover', params, 'default');
  }

  // ==================== 通用请求（带重试） ====================

  async get<T = unknown>(path: string, params?: object): Promise<ApiResponse<T>> {
    const response = await this.retryRequest(
      () => this.client.get<ApiResponse<T>>(path, { params }),
      path
    );
    return response.data;
  }

  async put<T = unknown>(path: string, data?: Record<string, unknown>): Promise<ApiResponse<T>> {
    const response = await this.retryRequest(
      () => this.client.put<ApiResponse<T>>(path, data),
      path
    );
    return response.data;
  }

  async post<T = unknown>(path: string, data?: Record<string, unknown>): Promise<ApiResponse<T>> {
    cache.invalidate(path.split('/')[1]); // 相关缓存失效
    const response = await this.retryRequest(
      () => this.client.post<ApiResponse<T>>(path, data),
      path
    );
    return response.data;
  }

  // ==================== 健康检查 ====================

  async healthCheck(): Promise<boolean> {
    try {
      const response = await this.client.get('/health', { baseURL: '' });
      return response.data.status === 'healthy';
    } catch {
      return false;
    }
  }

  // ==================== 缓存管理 ====================

  clearCache(pattern?: string): void {
    cache.invalidate(pattern);
  }

  getCacheStats() {
    return cache.getStats();
  }

  // ==================== 回测系统 ====================

  async runBacktest(
    symbol: string,
    strategy: string,
    params: Record<string, unknown> = {},
    startDate?: string,
    endDate?: string,
  ): Promise<ApiResponse<unknown>> {
    // 后端 backtestRunSchema 要求顶层 startDate/endDate 必填（YYYY-MM-DD），
    // 缺失会被稳定 400 —— 显式透传，不落在 params 里（顶层才是 schema 权威形态）
    const response = await this.client.post('/backtest/run', {
      symbol,
      strategy,
      params,
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
    });
    return response.data;
  }

  async getBacktestPresets(): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/backtest/presets', undefined, 'financial');
  }

  /**
   * 策略对比。契约以后端 backtestCompareSchema（validation.ts）为准：
   * - strategies 必须是**策略对象数组** [{ strategy, parameters? }]，≥2 个，
   *   不接受 string[]（历史上发 string[] 被稳定 400）；
   * - symbol/startDate/endDate（YYYY-MM-DD）为顶层必填字段。
   */
  async compareBacktests(
    symbol: string,
    strategies: Array<{
      strategy: 'ma_cross' | 'rsi_reversal' | 'macd_trend' | 'breakout';
      parameters?: Record<string, unknown>;
    }>,
    startDate: string,
    endDate: string,
    initialCapital?: number,
  ): Promise<ApiResponse<unknown>> {
    const response = await this.client.post('/backtest/compare', {
      symbol,
      strategies,
      startDate,
      endDate,
      ...(initialCapital != null ? { initialCapital } : {}),
    });
    return response.data;
  }

  // ==================== 投资组合 ====================

  async getPortfolios(): Promise<ApiResponse<unknown>> {
    return (await this.client.get('/portfolio')).data;
  }

  async getPortfolio(id: number): Promise<ApiResponse<unknown>> {
    return (await this.client.get(`/portfolio/${id}`)).data;
  }

  async getPortfolioRisk(): Promise<ApiResponse<unknown>> {
    return (await this.client.get('/risk-center/portfolio')).data;
  }

  async createPortfolio(name: string, description?: string, cashBalance?: number): Promise<ApiResponse<unknown>> {
    const response = await this.client.post('/portfolio', { name, description, cashBalance });
    cache.invalidate('portfolio');
    return response.data;
  }

  private versionHeader(revision: string) {
    if (!revision) throw Error('缺少资料版本，请刷新核对');
    return { headers: { 'If-Match': '"' + revision + '"' } };
  }

  async addPosition(portfolioId: number, position: Record<string, unknown>, revision: string): Promise<ApiResponse<unknown>> {
    const response = await this.client.post(`/portfolio/${portfolioId}/positions`, position, this.versionHeader(revision));
    return response.data;
  }

  async updatePosition(portfolioId: number, symbol: string, data: Record<string, unknown>, revision: string): Promise<ApiResponse<unknown>> {
    const response = await this.client.put(`/portfolio/${portfolioId}/positions/${symbol}`, data, this.versionHeader(revision));
    return response.data;
  }

  async deletePosition(portfolioId: number, symbol: string, revision: string): Promise<ApiResponse<unknown>> {
    const response = await this.client.delete(`/portfolio/${portfolioId}/positions/${symbol}`, this.versionHeader(revision));
    return response.data;
  }

  async deletePortfolio(id: number, revision: string): Promise<ApiResponse<unknown>> {
    const response = await this.client.delete(`/portfolio/${id}`, this.versionHeader(revision));
    return response.data;
  }

  // ==================== 新闻资讯 ====================

  async getNews(params: Record<string, unknown> = {}): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/news', params, 'default');
  }

  async getStockNews(symbol: string, limit: number = 10): Promise<ApiResponse<unknown>> {
    return this.cachedGet(`/news/stock/${symbol}`, { limit }, 'market');
  }

  async getNewsDetail(id: number): Promise<ApiResponse<unknown>> {
    return this.cachedGet(`/news/${id}`, undefined, 'financial');
  }

  async getNewsStats(): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/news/stats/overview', undefined, 'market');
  }

  // ==================== 选股器 ====================

  async getScreenerTemplates(): Promise<ApiResponse<{ presets: unknown[]; customs: unknown[] }>> {
    return (await this.client.get('/screener/templates')).data;
  }

  async runScreener(data: unknown): Promise<ApiResponse<unknown>> {
    const response = await this.retryRequest(
      () => this.client.post<ApiResponse<unknown>>('/screener/filter', data),
      '/screener/filter'
    );
    return response.data;
  }

  async saveScreenerTemplate(data: unknown): Promise<ApiResponse<unknown>> {
    return (await this.client.post('/screener/templates', data)).data;
  }

  async deleteScreenerTemplate(id: string, revision: string): Promise<ApiResponse<unknown>> {
    return (await this.client.delete(`/screener/templates/${encodeURIComponent(id)}`, this.versionHeader(revision))).data;
  }

  // ==================== 个股对比 ====================

  async compareStocks(symbols: string[]): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/compare', { symbols: symbols.join(',') }, 'default');
  }

  async compareRadar(symbols: string[]): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/compare/radar', { symbols: symbols.join(',') }, 'default');
  }

  // ==================== 财务数据 ====================

  async getFinancialSummary(symbol: string): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/financials/summary', { symbol }, 'default');
  }

  async getBalanceSheet(symbol: string, periods = 4): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/financials/balance-sheet', { symbol, periods }, 'market');
  }

  async getIncomeStatement(symbol: string, periods = 4): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/financials/income-statement', { symbol, periods }, 'market');
  }

  async getCashFlow(symbol: string, periods = 4): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/financials/cash-flow', { symbol, periods }, 'market');
  }

  // ==================== 社会/社区 ====================

  async getSocialComments(params: Record<string, unknown> = {}): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/social/comments', params, 'default');
  }

  async getSocialUsers(params: Record<string, unknown> = {}): Promise<ApiResponse<unknown>> {
    return this.cachedGet('/social/users', params, 'default');
  }
}

// 单例导出
export const apiService = new ApiService();

// 向后兼容的导出
export const getStocks = apiService.getStocks.bind(apiService);
export const getStock = apiService.getStock.bind(apiService);
export const getStockQuotes = apiService.getStockQuotes.bind(apiService);
export const getLatestQuote = apiService.getLatestQuote.bind(apiService);
export const batchGetQuotes = apiService.batchGetQuotes.bind(apiService);
export const getMarketSummary = apiService.getMarketSummary.bind(apiService);
export const getIndustryPerformance = apiService.getIndustryPerformance.bind(apiService);
export const getTopGainers = apiService.getTopGainers.bind(apiService);
export const getTopLosers = apiService.getTopLosers.bind(apiService);
export const getTopTurnover = apiService.getTopTurnover.bind(apiService);
export const healthCheck = apiService.healthCheck.bind(apiService);

// ==================== 通用请求封装 ====================
// 经过 apiService 拦截器的请求（自动重试 + 日志 + 缓存 + 响应拦截器）

async function rawGet<T = unknown>(url: string): Promise<T> {
  const response = await apiService.get<T>(url);
  return (response as any).data ?? response;
}

// ⚠️ 已移除（2026-10-31）：fetchOrderBook / fetchTimeShare。
// 这两个盘口·分时端点后端从未挂载（实现只存在于 backend/src/api/_archived/），
// 本地实测均返回 404「接口未找到」，且前端无任何页面/hook 调用。
// 恢复前必须先让后端注册对应路由，否则又是「点了没反应」的死链。

// ==================== 融资融券 ====================

export async function fetchMarginOverview() {
  return rawGet('/margin/overview');
}

export async function fetchMarginData(symbol: string, days = 30) {
  return rawGet(`/margin/${symbol}?days=${days}`);
}

export async function fetchMarginRank(type: string, count = 20): Promise<MarginRankEntry[]> {
  const result = await rawGet<{ rank: MarginRankEntry[] }>(`/margin/rank/${type}?count=${count}`);
  return result.rank;
}

export async function fetchMarginOverviewTyped(): Promise<MarginOverview & { dataSource?: string; notes?: string }> {
  return rawGet<MarginOverview & { dataSource?: string; notes?: string }>('/margin/overview');
}

export interface MarginTrendResp {
  records: MarginTradingData[];
  dataSource: string;
  notes?: string;
}
export async function fetchMarginTrend(days = 30): Promise<MarginTrendResp> {
  return rawGet<MarginTrendResp>(`/margin/trend?days=${days}`);
}

// ==================== 龙虎榜 ====================

export interface TopTraderSource {
  dataSource?: string;
  notes?: string;
  unavailableReason?: string;
}

export interface TopTraderSeatRank extends TopTraderSource {
  tradeDate?: string;
  rank: SeatRankEntry[];
}

// 兼容旧的裸响应和 sendSuccess 包装。内外层同时声明时，不能让来源名覆盖缺口。
function topTraderPayload<T extends TopTraderSource>(body: T | (ApiResponse<T> & TopTraderSource)): T {
  if (!('data' in body)) return body;
  const { data, dataSource, notes, unavailableReason } = body;
  if (!dataSource && !notes && !unavailableReason) return data;
  const sources = [dataSource, data?.dataSource].map(value => value?.trim().toLowerCase());
  const restriction = ['unavailable', 'mock', 'demo', 'placeholder', 'partial', 'degraded', 'stale']
    .find(value => sources.includes(value));
  const combine = (a?: string, b?: string) => a && b && a !== b ? a + '。' + b : a || b;
  return {
    ...data,
    dataSource: restriction ?? data?.dataSource ?? dataSource,
    notes: combine(data?.notes, notes),
    unavailableReason: combine(data?.unavailableReason, unavailableReason),
  };
}

export async function fetchTopTraderOverviewTyped(date?: string): Promise<TopTraderOverview & TopTraderSource> {
  const params = date ? `?date=${date}` : '';
  const response = await apiService.get<TopTraderOverview & TopTraderSource>(`/top-traders/overview${params}`);
  return topTraderPayload(response);
}

export async function fetchTopTraderOverview(date?: string) {
  const params = date ? `?date=${date}` : '';
  return rawGet(`/top-traders/overview${params}`);
}

export async function fetchTopTraderDetail(symbol: string, name?: string) {
  const params = name ? `?name=${encodeURIComponent(name)}` : '';
  return rawGet(`/top-traders/${symbol}${params}`);
}

export async function fetchTopTraderHistory(symbol: string, days = 10) {
  return rawGet(`/top-traders/history/${symbol}?days=${days}`);
}

export async function fetchTopTraderSeatRankWithMeta(count = 20): Promise<TopTraderSeatRank> {
  const response = await apiService.get<TopTraderSeatRank>(`/top-traders/seat/rank?count=${count}`);
  return topTraderPayload(response);
}

/** 保留旧调用方的数组返回契约。页面使用带有日期、来源和缺口说明的完整响应。 */
export async function fetchTopTraderSeatRank(count = 20): Promise<SeatRankEntry[] | undefined> {
  const result = await fetchTopTraderSeatRankWithMeta(count);
  if (!Array.isArray(result?.rank)) return undefined;
  return result.rank;
}

// ==================== 大宗交易 ====================

export async function fetchBlockTrades(params: { date?: string; symbol?: string; page?: number; pageSize?: number } = {}) {
  const query = new URLSearchParams();
  if (params.date) query.set('date', params.date);
  if (params.symbol) query.set('symbol', params.symbol);
  if (params.page) query.set('page', String(params.page));
  if (params.pageSize) query.set('pageSize', String(params.pageSize));
  return rawGet(`/block-trades?${query}`);
}

export async function fetchBlockTradeOverview() {
  return rawGet('/block-trades/overview');
}

export async function fetchBlockTradeHistory(symbol: string, days = 30) {
  return rawGet(`/block-trades/${symbol}?days=${days}`);
}

// ==================== 股东增减持 ====================

/**
 * 股东增减持：后端无支撑，三个函数已移除（死链清算 2026-10-06）。
 *
 * 事实依据：`/api/shareholder-changes`、`/api/shareholder-changes/overview`、
 * `/api/shareholder-changes/:symbol` 三条路径后端**从未 mount**——唯一实现
 * backend/src/api/_archived/shareholder-changes.ts 位于 _archived 目录，app.ts 的 import/mount
 * 列表里没有它（app.ts:406 只是在端点清单里留了一个字符串）。实测三条路径均返回 404。
 *后端也无任何等价端点可改指（`/api/lockup/*` 是限售解禁，语义不同，不能拿来冒充）。
 *
 * 为何是删除而非保留一个报错的函数：
 * 这三个导出全仓**零调用点**（唯一用过股东数据的 ShareholderChangesPage.tsx 本身也在
 * _archived 下，且它走自己的 apiService.get，不调这三个函数）。保留只会让下一位开发者
 * 以为「股东增减持已接入」，一旦被调用就是静默 404 —— 这正是本次要清除的死链类型。
 *若日后后端补齐该模块，请按真实契约重新实现并同步恢复导出。
 *
 * 已上报：后端需在 app.ts mount 该 router（或明确标注该功能不做），见交接报告。
 */

// ==================== 限售股解禁 ====================

export async function fetchLockupCalendar(year?: number, month?: number) {
  const now = new Date();
  const params = new URLSearchParams({
    year: String(year || now.getFullYear()),
    month: String(month || now.getMonth() + 1),
  });
  return rawGet(`/lockup/calendar?${params}`);
}

export async function fetchLockupRank(year?: number, month?: number) {
  const now = new Date();
  const params = new URLSearchParams({
    year: String(year || now.getFullYear()),
    month: String(month || now.getMonth() + 1),
  });
  return rawGet(`/lockup/rank?${params}`);
}

export async function fetchLockupHistory(symbol: string, months = 12) {
  return rawGet(`/lockup/${symbol}?months=${months}`);
}

// ==================== AI 智能选股 ====================

export async function fetchAIRecommendations(strategy?: string) {
  const params = strategy ? `?strategy=${strategy}` : '';
  return rawGet(`/ai/recommendations${params}`);
}

export async function fetchAIDiagnosis(symbol: string) {
  return rawGet(`/ai/diagnose/${symbol}`);
}

export async function fetchAISectorRotation() {
  return rawGet('/ai/sector-rotation');
}

export async function fetchAIAlertSuggestions() {
  return rawGet('/ai/alert-suggestions');
}
