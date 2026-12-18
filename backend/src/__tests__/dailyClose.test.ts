import { requireLocalPostgres } from '../db/localPostgres';
import { describe, expect, it } from 'vitest';
import { coverage, closedWindow, decodeBars, symbolKey } from '../data-sync/dailyClose';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readClose } from '../data-sync/closeSource';
import { closeDates } from '../data-sync/reconcile';

const D = '2026-12-16';
const quote = (day: string, amount = '100.25') => [
  day,
  '10',
  '10',
  '10.1',
  '9.9',
  '1000',
  {},
  '0.3',
  amount,
];
describe('收盘补齐按证券和交易日而非最大日期验收', () => {
  it('当天有报价仍须列出未解释的缺失证券，明确停牌不误报', () => {
    const r = coverage([1, 2, 3], [1], new Set([2]));
    expect(r.missing).toEqual([3]);
    expect(r.ok).toBe(false);
    expect(coverage([1, 2, 3], [1, 3], new Set([2])).ok).toBe(true);
    expect(coverage([1, 2], [1, 1], new Set([2])).ok).toBe(false);
    expect(coverage([1, 2], [1, 2], new Set([2])).ok).toBe(false);
  });
  it('按上海时间 19 时切换，休市不制造日期，未核实的跨年日历阻断写入', () => {
    expect(closedWindow(2, new Date('2026-12-14T10:59:59Z'))).toEqual(['2026-12-10', '2026-12-11']);
    expect(closedWindow(2, new Date('2026-12-14T11:00:00Z'))).toEqual(['2026-12-11', '2026-12-14']);
    expect(closedWindow(1, new Date('2026-12-13T12:00:00Z'))).toEqual(['2026-12-11']);
    expect(() => closedWindow(2, new Date('2098-01-06T11:00:00Z'))).toThrow();
  });
  it('只收同交易所 A 股，排除指数', () => {
    expect(symbolKey('000001.SZ')).toBe('sz000001');
    expect(symbolKey('000001.SH')).toBeNull();
    expect(symbolKey('399001.SZ')).toBeNull();
  });
  it('不复权、换手率可空、科创板股转换为手，除权参考价与前收盘分开', () => {
    const b = quote(D);
    b[5] = '100000';
    b[6] = { fh_sh: '1', FHcontent: '10派1元' };
    b[7] = '';
    const rows = decodeBars('sh688981', [quote('2026-12-15'), b], new Set([D]));
    expect(rows[0]).toMatchObject({
      trade_date: D,
      volume: 1000,
      turnover: 1000000,
      change_amount: 0.1,
      turnover_rate: null,
      market_cap: null,
    });
  });
  it('拒绝缺值、单位错误、矛盾价格、乱序和重复键，禁止拿未来记录补过去', () => {
    for (const [n, s] of [
      [1, ''],
      [2, 'NaN'],
      [3, '1'],
      [4, '0'],
      [5, '-1'],
      [8, ''],
      [8, '10000'],
    ] as const) {
      const b = quote(D);
      b[n] = s;
      expect(() => decodeBars('sz000001', [b], new Set([D]))).toThrow();
    }
    expect(() => decodeBars('sz000001', [quote(D), quote(D)], new Set([D]))).toThrow();
    expect(() => decodeBars('sz000001', [quote(D), quote('2026-12-15')], new Set([D]))).toThrow();
    expect(decodeBars('sz000001', [quote(D)], new Set(['2026-12-15']))).toEqual([]);
    expect(() => decodeBars('sz000001', [quote('2026-12-13')], new Set(['2026-12-13']))).toThrow();
  });
});

describe('原始回执和停牌例外', () => {
  it('有成交却缺日、缺独立证明、复权混用和独立源有成交均须拒绝', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clair-test-'));
    const s = { id: 1, symbol: '000001.SZ', key: 'sz000001' };
    const qt = Array(50).fill('');
    qt[2] = '000001';
    qt[6] = '1000';
    qt[30] = '20261217150500';
    const save = (f: string, o: unknown) => writeFile(join(root, f + '.json'), JSON.stringify(o));
    const history = {
      symbol: s.key,
      url: 'https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=sz000001,day,,,20,',
      response: {
        code: 0,
        data: { sz000001: { day: [quote('2026-12-15'), quote('2026-12-17')] } },
      },
    };
    const load = () => readClose([s], root, [D]);
    try {
      await save('status', { sz000001: qt });
      await save(s.key, history);
      await expect(load()).rejects.toThrow('ENOENT');
      const proof = ['2026-12-15', '2026-12-17'].map((day) => ({ day, volume: 100 }));
      await save(s.key + '.check', proof);
      expect((await load()).receipts[0].exclusions.get(D)).toBe('two_sources_without_bar');
      await save(s.key + '.check', [...proof, { day: D, volume: 100 }]);
      await expect(load()).rejects.toThrow('另一行情源');
      qt[30] = '20261216150100';
      await save('status', { sz000001: qt });
      await expect(load()).rejects.toThrow('当日有成交');
      await save(s.key, { ...history, url: history.url + 'qfq' });
      await expect(load()).rejects.toThrow('复权口径');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('显式参数同样禁止未来日期和周末', () => {
    expect(() => closeDates(2, '2099-10-01')).toThrow();
    expect(() => closeDates(2, '2026-01-10')).toThrow();
  });
});

describe('本机采集的数据库边界', () => {
  it('接受本地套接字和回环，不允许其他地址或空回执', () => {
    for (const address of [null, '127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      expect(requireLocalPostgres({ name: 'clair', address })).toBe('clair');
    }
    for (const address of ['', '192.0.2.1', '::ffff:192.0.2.1', '10.0.0.1']) {
      expect(() => requireLocalPostgres({ name: 'clair', address })).toThrow('回环');
    }
    expect(() => requireLocalPostgres()).toThrow('回环');
  });
});
