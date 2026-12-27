import { apiFetch } from './api';
import { qualifiedMarket, toStockSymbol } from './symbolCode';

type Row = Record<string, unknown>;
export const asRow = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
export const text = (v: unknown) => typeof v === 'string' && v.trim() ? v : null;

export interface WatchlistBatch {
  rows: Map<string, Row>;
  source: 'real' | 'partial' | 'unavailable';
  reason: string | null;
}

interface Part {
  symbols: string[];
  data: Row;
  workerQuotes?: unknown[];
  source: WatchlistBatch['source'];
  reason: string | null;
}

type Options = { tracking: true; days?: never } | { tracking?: false; days?: number };

async function readPart(symbols: string[], signal: AbortSignal, { tracking, days }: Options): Promise<Part> {
  const request = tracking ? apiFetch : fetch;
  try {
    const response = await request(days ? '/api/tech/batch' : '/api/stocks/batch/quotes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbols, days }),
      signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = asRow(await response.json());
    const data = asRow(payload.data ?? payload);
    const sources = [payload.dataSource, data.dataSource];
    const reason = text(payload.unavailableReason) ?? text(data.unavailableReason) ?? text(data.message);
    if ((tracking ? !payload.success : payload.success === false) || sources.includes('unavailable')) {
      return { symbols, data: {}, source: 'unavailable', reason };
    }
    // 追踪旧接口允许 success + 完整行情省略来源，复盘仍需明确 real。
    const legacy = tracking && sources.every(source => source == null);
    const complete = legacy || (sources.includes('real') && !sources.includes('partial'));
    const workerQuotes = !days && Array.isArray(payload.data) ? payload.data : undefined;
    return { symbols, data, workerQuotes, source: complete ? 'real' : 'partial', reason };
  } catch {
    return { symbols, data: {}, source: 'unavailable', reason: '请求失败，未取得可核验结果。' };
  }
}

// 旧接口可省略窗口。按请求顺序比较已声明的字段，避免先返回的批次决定基准。
function matchesWindow(data: Row, days: number, reference: Row) {
  const freshness = asRow(data.freshness);
  if (freshness.verdict === 'FAIL' || (data.days != null && Number(data.days) !== days)) return false;
  const window = {
    expectedDays: data.expectedDays ?? freshness.expectedDays,
    expectedTradeDate: freshness.expectedTradeDate ?? data.expectedTradeDate,
    latestTradeDate: freshness.latestTradeDate,
    windowTradingDays: freshness.windowTradingDays ?? data.windowTradingDays,
    asOf: data.asOf,
  };
  const fields = Object.entries(window).filter(([, value]) => value != null);
  if (fields.some(([key, value]) => key in reference && JSON.stringify(value) !== JSON.stringify(reference[key]))) {
    return false;
  }
  Object.assign(reference, Object.fromEntries(fields));
  return true;
}

type QuoteIssue = 'conflict' | 'unverified';

// Worker 回执中的 requested 只关联请求。行情的证券标识和交易所须另外核对。
function matchQuote(row: Row, requested: Map<string, string>, worker: boolean):
  { key: string; issue?: QuoteIssue } | undefined {
  const symbol = text(row.symbol ?? row.code)?.trim() ?? '';
  const qualified = qualifiedMarket(symbol);
  const market = text(row.market)?.trim().toLowerCase();
  const knownMarket = market === 'sh' || market === 'sz' || market === 'bj';
  const responseKey = qualified ? toStockSymbol(symbol)
    : knownMarket && /^\d{6}$/.test(symbol) ? market + symbol : undefined;
  const legacyKey = toStockSymbol(symbol);
  // 旧 data.stocks 可原样返回请求的裸码。仅相同的原始标识相认，禁止借给带市场的标的。
  const exactLegacy = !worker && row.market == null && !qualified && requested.get(legacyKey) === symbol;
  const observed = responseKey ?? (exactLegacy ? legacyKey : undefined);

  const echo = text(row.requested)?.trim() ?? '';
  const echoKey = toStockSymbol(echo);
  const sent = requested.get(echoKey);
  const matchedEcho = sent != null && (echo === sent || (qualifiedMarket(echo) != null && qualifiedMarket(sent) != null));
  const needsEcho = worker || row.requested != null;
  const key = needsEcho && matchedEcho ? echoKey : observed;
  if (!key || !requested.has(key)) return undefined;

  if ((needsEcho && echo && !matchedEcho) || (observed && observed !== key)
    || (qualified && knownMarket && qualified.market !== market)) {
    return { key, issue: 'conflict' };
  }
  const expected = qualifiedMarket(key);
  if (expected && /^\d{6}$/.test(symbol) && symbol !== expected.code) return { key, issue: 'conflict' };

  // 同行同时声明 symbol 和 code 时，两个证券标识也必须相符。
  if (row.symbol != null && row.code != null) {
    const code = text(row.code)?.trim();
    const extra = qualifiedMarket(code ?? '');
    if (extra ? toStockSymbol(code ?? '') !== key : code !== (expected?.code ?? symbol)) {
      return { key, issue: 'conflict' };
    }
  }
  if (!observed || (row.market != null && !knownMarket) || (needsEcho && !matchedEcho)) {
    return { key, issue: 'unverified' };
  }
  return { key };
}

/** 每个接口最多两批并行。只接纳本批请求的市场和代码，展示顺序仍由本地成员决定。 */
export async function loadWatchlistBatch(input: string[], signal: AbortSignal,
  options: Options = {}): Promise<WatchlistBatch> {
  const { days } = options;
  const unique = new Map<string, string>();
  for (const symbol of input) {
    const code = toStockSymbol(symbol);
    if (code && !unique.has(code)) unique.set(code, symbol);
  }
  const symbols = Array.from(unique.values());
  const limit = days ? 40 : 100;
  const parts: Part[] = [];
  let offset = 0;
  async function consume() {
    while (!signal.aborted && offset < symbols.length) {
      const start = offset;
      offset += limit;
      parts[start / limit] = await readPart(symbols.slice(start, offset), signal, options);
    }
  }
  await Promise.all([consume(), consume()]);
  const rows = new Map<string, Row>();
  const quoteIssues = new Map<string, QuoteIssue>();
  const reference = {};
  let complete = true;
  let reason: string | null = null;
  for (const part of parts) {
    if (part.source !== 'real') complete = false;
    reason ??= part.reason;
    if (part.source === 'unavailable') continue;
    if (days) {
      const requested = new Set(part.symbols.map(toStockSymbol));
      if (!matchesWindow(part.data, days, reference)) {
        reason = '部分批次的技术指标窗口不一致，已排除。';
        complete = false;
        continue;
      }
      for (const [key, value] of Object.entries(asRow(part.data.data ?? part.data))) {
        const code = toStockSymbol(key);
        const row = asRow(value);
        if (!requested.has(code) || (row.symbol != null && toStockSymbol(text(row.symbol) ?? '') !== code)) continue;
        rows.set(code, row);
      }
    } else {
      const stocks = part.workerQuotes ?? part.data.stocks ?? part.data.quotes;
      if (!Array.isArray(stocks)) continue;
      const requestSymbols = new Map(part.symbols.map(symbol => [toStockSymbol(symbol), symbol.trim()]));
      for (const item of stocks) {
        const row = asRow(item);
        const identity = matchQuote(row, requestSymbols, part.workerQuotes !== undefined);
        if (!identity) continue;
        const { key, issue } = identity;
        if (issue) {
          rows.delete(key);
          if (quoteIssues.get(key) !== 'conflict') quoteIssues.set(key, issue);
          continue;
        }
        if (quoteIssues.has(key)) continue;
        const latest = asRow(row.latestQuote);
        if (row.dataSource === 'unavailable' || latest.dataSource === 'unavailable') {
          reason ??= text(row.unavailableReason) ?? text(latest.unavailableReason);
          continue;
        }
        if (row.dataSource === 'partial' || latest.dataSource === 'partial') complete = false;
        rows.set(key, row);
      }
    }
  }
  const notices = (['conflict', 'unverified'] as const).flatMap(issue => {
    const affected = symbols.filter(symbol => quoteIssues.get(toStockSymbol(symbol)) === issue);
    if (!affected.length) return [];
    const label = issue === 'conflict' ? '证券代码或市场冲突' : '证券代码或市场无法核实';
    return [`${affected.join('、')} 的报价${label}，报价和行业不可用。`];
  });
  if (notices.length) reason = [...notices, reason].filter(Boolean).join(' ');
  const source = !rows.size ? 'unavailable' : complete && rows.size === symbols.length ? 'real' : 'partial';
  return { rows, source, reason };
}
