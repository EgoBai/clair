/**
 * P1-E 回归测试：成交量单位分裂（写侧归一为「手」）
 *
 * ## 被锁住的缺陷（2026-12-14 实测）
 * 腾讯接口（实时 `parts[6]` / K 线 `idx5`）对科创板（688/689）返回的成交量单位是「股」，
 * 其余板块（60/00/30/8/4）是「手」。实测库内 68 前缀
 * `median(turnover / (volume × close)) ≈ 1`，主板/创业板 ≈ 100。
 * 所有读侧（screener 阈值、前端 formatVolumeLots、worker volumeScore）都按「手」消费，
 * 于是 688 量能被放大 100 倍 → 选股 TOP20 全是 688、行业量能打分偏移。
 *
 * ## 修法
 * **写侧归一**：`normalizeVolumeToLots` 对 68 前缀 ÷100 四舍五入为「手」入库，其余原样。
 * 本测试用桩腾讯响应直接打在真实生产解析方法上：
 * - 实时路径：`fetchTencentQuotes` → `parseTencentResponse`
 * - K 线路径：`fetchTencentKLine` → `parseKLineResponse`
 *
 * ## 红绿说明（E3）
 * 修复前（旧代码 `const volume = v(6)` / `volume: k(5)`）：
 * - 688 用例：解析结果 = 1,000,000（股），断言 `toBe(10_000)` ⇒ **红**
 * - 600000 用例：解析结果 = 1,000,000（手），断言 `toBe(1_000_000)` ⇒ 绿
 * 修复后：688 用例变绿，600000 保持绿（不得误伤非 68 板块）。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── mock 掉会触发副作用的依赖（连库 / 加载股票列表 / 起 WebSocket）──
vi.mock('../db/dbFactory', () => ({ db: {} }));
vi.mock('../db/InMemoryDatabase', () => ({ getInMemoryDb: () => ({ stocks: [] }) }));
vi.mock('../websocket/server', () => ({
  wsService: { pushQuoteUpdate: vi.fn() },
}));

/** 记录 axios.get 的每次调用参数，供断言 / 按调用分派响应 */
const axiosGetMock = vi.fn();
vi.mock('axios', () => ({
  default: {
    get: (...args: unknown[]) => axiosGetMock(...args),
  },
}));

import iconv from 'iconv-lite';
import { DataSyncService } from '../data-sync/DataSyncService';

/**
 * 构造腾讯**实时**行情响应行（`v_shXXXXXX="..."`）。
 *
 * 字段索引依据 `parseTencentResponse` 的实际读取位置：
 * [1]名称 [2]代码 [3]现价 [4]昨收 [5]开 [6]量 [30]session时间戳 [32]涨跌幅
 * [33]高 [34]低 [37]成交额(万元) [38]换手 [39]PE [43]振幅 [44]流通市值 [45]总市值 [46]PB
 */
function buildRealtimeLine(opts: {
  code: string;
  respKey: string;
  name: string;
  volume: string; // 上游原值（68 前缀=股，其余=手）
}): string {
  const parts: string[] = new Array(50).fill('');
  parts[0] = '1';
  parts[1] = opts.name;
  parts[2] = opts.code;
  parts[3] = '121.50'; // 现价
  parts[4] = '119.80'; // 昨收
  parts[5] = '120.00'; // 开（非 0）
  parts[6] = opts.volume;
  parts[30] = '20261211150000'; // session 时间戳（可解析，且交易日）
  parts[32] = '1.42';
  parts[33] = '123.00';
  parts[34] = '119.50';
  parts[37] = '121500'; // 成交额（万元）
  parts[38] = '1.23';
  parts[39] = '82.4';
  parts[43] = '2.92';
  parts[44] = '2.3e6';
  parts[45] = '2.3e6';
  parts[46] = '5.2';
  return `v_${opts.respKey}="${parts.join('~')}";`;
}

const gbkBody = (text: string): Buffer => iconv.encode(text, 'gbk');

type ParsedQuote = { symbol: string; volume: number; openPrice: number; sessionDate: string };

type KRow = [string, string, string, string, string, string, Record<string, unknown>, string, string];

/** 构造腾讯 K 线（newfqkline，不复权 day）响应体：idx5 = 上游成交量（68 前缀=股，其余=手） */
function klineResp(respKey: string, volumeIdx5: string) {
  const rows: KRow[] = [
    ['2026-12-11', '120.00', '121.50', '123.00', '119.50', volumeIdx5, {}, '1.23', '121500.00'],
  ];
  return { code: 0, msg: '', data: { [respKey]: { day: rows, qt: {}, version: '1' } } };
}

describe('P1-E 成交量单位归一（写侧统一为「手」）', () => {
  let service: DataSyncService;
  const priv = () =>
    service as unknown as {
      fetchTencentKLine(
        symbol: string,
        days: number,
      ): Promise<{ rows: { symbol: string; tradeDate: string; volume: number; closePrice: number }[] }>;
    };

  beforeEach(() => {
    axiosGetMock.mockReset();
    service = new DataSyncService();
  });

  // ───────────────────────── 实时路径 ─────────────────────────

  it('实时路径 · 688 科创板：上游 volume=1,000,000（股）→ 落库口径 10,000（手）', async () => {
    axiosGetMock.mockImplementation(async (_url: string, config: { proxy?: unknown }) => {
      if (config?.proxy !== false) throw new Error('Request failed with status code 400');
      return {
        data: gbkBody(
          buildRealtimeLine({ code: '688981', respKey: 'sh688981', name: '中芯国际', volume: '1000000' }),
        ),
        status: 200,
      };
    });

    const quotes: ParsedQuote[] = await (service as any).fetchTencentQuotes(['sh688981']);

    expect(quotes).toHaveLength(1);
    expect(quotes[0].symbol).toBe('688981.SH');
    // 🔴 修复前这里是 1000000（股）→ 本断言红；修复后为 10000（手）→ 绿
    expect(quotes[0].volume).toBe(10_000);
  });

  it('实时路径 · 689（CDR，同属 68 前缀）：同样 ÷100 归一为手', async () => {
    axiosGetMock.mockImplementation(async (_url: string, config: { proxy?: unknown }) => {
      if (config?.proxy !== false) throw new Error('Request failed with status code 400');
      return {
        data: gbkBody(
          buildRealtimeLine({ code: '689009', respKey: 'sh689009', name: '九号公司', volume: '2345600' }),
        ),
        status: 200,
      };
    });

    const quotes: ParsedQuote[] = await (service as any).fetchTencentQuotes(['sh689009']);

    expect(quotes).toHaveLength(1);
    expect(quotes[0].symbol).toBe('689009.SH');
    expect(quotes[0].volume).toBe(23_456);
  });

  it('实时路径 · 600000 主板：上游 volume=1,000,000（本来就是手）→ 原样不动', async () => {
    axiosGetMock.mockImplementation(async (_url: string, config: { proxy?: unknown }) => {
      if (config?.proxy !== false) throw new Error('Request failed with status code 400');
      return {
        data: gbkBody(
          buildRealtimeLine({ code: '600000', respKey: 'sh600000', name: '浦发银行', volume: '1000000' }),
        ),
        status: 200,
      };
    });

    const quotes: ParsedQuote[] = await (service as any).fetchTencentQuotes(['sh600000']);

    expect(quotes).toHaveLength(1);
    expect(quotes[0].symbol).toBe('600000.SH');
    // 非 68 前缀不得被 ÷100（防止「一刀切」误伤主板）
    expect(quotes[0].volume).toBe(1_000_000);
  });

  it('实时路径 · 688 上游零成交仍被 P0-STALEPX 守卫剔除（归一不得改变守卫语义）', async () => {
    axiosGetMock.mockImplementation(async (_url: string, config: { proxy?: unknown }) => {
      if (config?.proxy !== false) throw new Error('Request failed with status code 400');
      return {
        data: gbkBody(
          buildRealtimeLine({ code: '688981', respKey: 'sh688981', name: '中芯国际', volume: '0' }),
        ),
        status: 200,
      };
    });

    const quotes: ParsedQuote[] = await (service as any).fetchTencentQuotes(['sh688981']);
    expect(quotes).toEqual([]);
  });

  it('实时路径 · 混合批次：688 归一、600000 原样（同批各自按前缀处理）', async () => {
    axiosGetMock.mockImplementation(async (_url: string, config: { proxy?: unknown }) => {
      if (config?.proxy !== false) throw new Error('Request failed with status code 400');
      const lines = [
        buildRealtimeLine({ code: '688981', respKey: 'sh688981', name: '中芯国际', volume: '1000000' }),
        buildRealtimeLine({ code: '600000', respKey: 'sh600000', name: '浦发银行', volume: '1000000' }),
      ].join('\n');
      return { data: gbkBody(lines), status: 200 };
    });

    const quotes: ParsedQuote[] = await (service as any).fetchTencentQuotes(['sh688981', 'sh600000']);
    const bySym = new Map(quotes.map((q) => [q.symbol, q]));
    expect(bySym.get('688981.SH')?.volume).toBe(10_000);
    expect(bySym.get('600000.SH')?.volume).toBe(1_000_000);
  });

  // ───────────────────────── K 线路径 ─────────────────────────

  it('K 线路径 · 688 科创板：上游 idx5=1,000,000（股）→ 10,000（手）', async () => {
    axiosGetMock.mockResolvedValue({ data: klineResp('sh688981', '1000000.00'), status: 200 });

    const { rows } = await priv().fetchTencentKLine('688981.SH', 10);

    expect(rows).toHaveLength(1);
    expect(rows[0].symbol).toBe('688981.SH');
    expect(rows[0].closePrice).toBe(121.5);
    // 🔴 修复前这里是 1000000（股）→ 红；修复后 10000（手）→ 绿
    expect(rows[0].volume).toBe(10_000);
  });

  it('K 线路径 · 600000 主板：上游 idx5=1,000,000（手）→ 原样不动', async () => {
    axiosGetMock.mockResolvedValue({ data: klineResp('sh600000', '1000000.00'), status: 200 });

    const { rows } = await priv().fetchTencentKLine('600000.SH', 10);

    expect(rows).toHaveLength(1);
    expect(rows[0].symbol).toBe('600000.SH');
    expect(rows[0].volume).toBe(1_000_000);
  });
});
