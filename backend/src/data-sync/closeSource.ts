import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodeBars, type CloseBar } from './dailyClose';

const api = 'https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get';
const headers = { Referer: 'https://finance.qq.com' };
type QuoteMap = Record<string, string[]>;
export type Equity = { id: number; symbol: string; key: string };
export type Receipt = {
  stock: Equity;
  bars: CloseBar[];
  exclusions: Map<string, string>;
  digest: string;
};
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

async function save(file: string, data: unknown) {
  await writeFile(file + '.pending', JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  await rename(file + '.pending', file);
}
// 有界重试（N0-2）：11k+ 次请求任一网络抖动/超时/429/5xx 不再整批弃掉；
// 每次仍限 20s、最多 3 次尝试，4xx（非 429/408）立即失败，不无限重试。
const GET_ATTEMPTS = 3;
// 网络失败在审计里只留「fetch failed」时无法区分 DNS、连接被拒与超时。保留底层代码便于定位上游不可用。
function describeNetworkError(error: unknown): Error {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null | undefined)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : undefined;
  const message = error instanceof Error ? error.message : '上游请求失败';
  return Error(code ? `${message}（${code}）` : message);
}
async function get(url: string) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= GET_ATTEMPTS; attempt++) {
    let response: Response | null = null;
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(20000), redirect: 'error' });
    } catch (error) {
      lastError = error; // 网络失败/超时：可重试
    }
    if (response) {
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      lastError = Error('上游 HTTP ' + response.status);
      if (response.status < 500 && response.status !== 429 && response.status !== 408) throw lastError;
    }
    if (attempt < GET_ATTEMPTS) await sleep(400 * attempt);
  }
  throw lastError instanceof Error ? describeNetworkError(lastError) : Error('上游请求失败');
}

// 每次抓取使用新目录。半途失败时留下已收回执，不能混用不同批次缓存。
export async function fetchClose(stocks: Equity[], root: string, days: string[]) {
  const depth = Math.max(20, days.length + 8);
  await mkdir(root, { mode: 0o700 });
  const quotes: QuoteMap = {};
  for (let start = 0; start < stocks.length; start += 180) {
    const keys = stocks.slice(start, start + 180).map((s) => s.key);
    const response = await get('https://qt.gtimg.cn/q=' + keys.join(','));
    const data = new TextDecoder('gb18030').decode(await response.arrayBuffer());
    for (const [, key, line] of data.matchAll(/v_((?:sh|sz)\d{6})="([^"]*)"/g)) {
      if (!keys.includes(key) || quotes[key]) throw Error('快照错配或重复 ' + key);
      quotes[key] = line.split('~');
    }
    if (keys.some((key) => quotes[key]?.[2] !== key.slice(2)))
      throw Error('快照返回不完整，页起点 ' + start);
    await sleep(400);
  }
  await save(join(root, 'status.json'), quotes);
  let index = 0,
    due = 0,
    stopped = false;
  async function worker() {
    try {
      while (index < stocks.length && !stopped) {
        const { key } = stocks[index++];
        const now = Date.now();
        due = Math.max(due, now) + 120;
        await sleep(due - now);
        if (stopped) break;
        const url = api + '?param=' + key + ',day,,,' + depth + ',';
        const response = (await (await get(url)).json()) as {
          code: number;
          data?: Record<string, { day?: unknown[] }>;
        };
        if (response.code !== 0 || !Array.isArray(response.data?.[key]?.day)) {
          throw Error('缺失不复权日线 ' + key);
        }
        await save(join(root, key + '.json'), {
          url,
          symbol: key,
          asOf: new Date().toISOString(),
          response,
        });
        const bars = response.data?.[key]?.day;
        if (Array.isArray(bars)) {
          const dates = bars.map((x) => String((x as unknown[])[0]));
          if (days.some((d) => dates[0] < d && dates[dates.length - 1] > d && !dates.includes(d))) {
            const check = await get(
              'https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=' +
                key +
                '&scale=240&ma=no&datalen=' +
                Math.max(30, depth + 10),
            );
            await save(join(root, key + '.check.json'), await check.json());
          }
        }
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  }
  const results = await Promise.allSettled(Array.from({ length: 5 }, worker));
  for (const r of results) if (r.status === 'rejected') throw r.reason;
}

export async function readClose(stocks: Equity[], root: string, days: string[]) {
  const wanted = new Set(days);
  const statusRaw = await readFile(join(root, 'status.json'), 'utf8');
  const quotes = JSON.parse(statusRaw) as QuoteMap;
  const receipts: Receipt[] = [];
  const last = days[days.length - 1];
  const hash = createHash('sha256').update(statusRaw);
  let matched = 0;
  for (const stock of stocks) {
    const { key } = stock;
    const qt = quotes[key];
    if (!Array.isArray(qt) || qt[2] !== key.slice(2)) throw Error('缺少独立证券状态 ' + key);
    const text = await readFile(join(root, key + '.json'), 'utf8');
    const packet = JSON.parse(text);
    if (
      packet.symbol !== key ||
      !packet.url.startsWith(api + '?param=' + key + ',day,,,') ||
      !/^\d+,$/.test(packet.url.split('day,,,')[1])
    )
      throw Error('来源或复权口径不符 ' + key);
    const node = packet.response?.data?.[key];
    const raw = packet.response?.code === 0 ? node?.day : null;
    const dead = ['D', 'U'].includes(qt[40]) && qt[6] === '0';
    if (!Array.isArray(raw)) throw Error('不复权日线返回不完整 ' + key);
    const bars = decodeBars(key, raw, wanted, qt);
    const dates = new Set(bars.map((b) => b.trade_date));
    const qtDate = String(qt[30]).slice(0, 8);
    const snapshot = bars.find((b) => b.trade_date.replaceAll('-', '') === qtDate);
    if (snapshot && Number(qt[6]) > 0 && Number(String(qt[30]).slice(8, 12)) >= 1500) {
      const lots = key.startsWith('sh68') ? Math.round(Number(qt[6]) / 100) : Number(qt[6]);
      if (snapshot.close_price !== Number(qt[3]) || snapshot.volume !== lots)
        throw Error('收盘快照与日线不一致 ' + key);
      matched++;
    }
    const exclusions = new Map<string, string>();
    for (const day of days) {
      if (dates.has(day)) continue;
      if (day.replaceAll('-', '') === qtDate && Number(qt[6]) > 0)
        throw Error('当日有成交却无日线 ' + key + ' ' + day);
      if (dead && !bars.length && (!raw?.length || raw[raw.length - 1][0] < days[0])) {
        exclusions.set(day, qt[40]);
      } else if (qt[40] === 'S' && Number(qt[6]) === 0 && day > (bars.at(-1)?.trade_date ?? '')) {
        exclusions.set(day, 'S');
      } else if (raw?.length && raw[0][0] < day && raw[raw.length - 1][0] > day) {
        // 只记录被前后真实交易记录夹住的缺日，须另有独立日期回执方可豁免。
        const proof = JSON.parse(await readFile(join(root, key + '.check.json'), 'utf8'));
        if (
          !Array.isArray(proof) ||
          proof.some(
            (x) =>
              !/^\d{4}-\d\d-\d\d$/.test(x.day) ||
              !Number.isFinite(Number(x.volume)) ||
              Number(x.volume) <= 0,
          ) ||
          !proof.some((x) => x.day < day) ||
          !proof.some((x) => x.day > day) ||
          proof.some((x) => x.day === day)
        ) {
          throw Error('另一行情源未证实空档 ' + key + ' ' + day);
        }
        hash.update(JSON.stringify(proof));
        exclusions.set(day, 'two_sources_without_bar');
      } else {
        throw Error('无依据的缺失 ' + key + ' ' + day + '，截至 ' + last);
      }
    }
    const sha = digest(text);
    hash.update(key + sha);
    receipts.push({ stock, bars, exclusions, digest: sha });
  }
  return { receipts, matched, sha: hash.digest('hex') };
}
