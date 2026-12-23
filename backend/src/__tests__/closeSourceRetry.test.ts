import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchClose } from '../data-sync/closeSource';

const stock = { id: 1, symbol: '600519.SH', key: 'sh600519' };
const days = ['2026-12-18'];
const quoteText = 'v_sh600519="1~x~600519~1500.00";';
const klineBody = JSON.stringify({
  code: 0,
  data: { sh600519: { day: [['2026-12-18', '1500', '1500', '1500', '1500', '100']] } },
});
const json = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
const text = (body: string, status = 200) => new Response(body, { status });

let dir: string | null = null;
afterEach(async () => {
  vi.unstubAllGlobals();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

async function run(stub: (url: string) => Promise<Response> | Response) {
  dir = await mkdtemp(join(tmpdir(), 'clair-close-retry-'));
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return stub(url);
  });
  vi.stubGlobal('fetch', fetchMock);
  const root = join(dir, 'source');
  await fetchClose([stock], root, days);
  return { fetchMock, root };
}

describe('收盘抓取的有界重试（N0-2）', () => {
  it('网络抖动一次（TypeError: fetch failed）后自动重试并完成，不丢弃整批', async () => {
    let klineAttempts = 0;
    const { fetchMock, root } = await run((url) => {
      if (url.startsWith('https://qt.gtimg.cn/q=')) return text(quoteText);
      if (url.startsWith('https://web.ifzq.gtimg.cn/')) {
        klineAttempts++;
        if (klineAttempts === 1) throw new TypeError('fetch failed');
        return json(klineBody);
      }
      throw Error('unexpected ' + url);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 次快照 + 2 次 K 线（首次失败后重试成功）
    const saved = JSON.parse(await readFile(join(root, 'sh600519.json'), 'utf8'));
    expect(saved.symbol).toBe('sh600519');
  });

  it('HTTP 5xx/429 有限重试后成功；仍失败则如实抛错且不超过上限', async () => {
    let klineAttempts = 0;
    const { fetchMock } = await run((url) => {
      if (url.startsWith('https://qt.gtimg.cn/q=')) return text(quoteText);
      klineAttempts++;
      return klineAttempts < 3 ? text('busy', 503) : json(klineBody);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4); // 1 + 3
    expect(klineAttempts).toBe(3);

    vi.unstubAllGlobals();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(join(tmpdir(), 'clair-close-retry-'));
    let attempts = 0;
    const failMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://qt.gtimg.cn/q=')) return text(quoteText);
      attempts++;
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', failMock);
    await expect(fetchClose([stock], join(dir, 'source'), days)).rejects.toThrow();
    expect(attempts).toBe(3); // 有界：最多 3 次尝试，不无限重试
  });

  it('HTTP 4xx（非 429）不重试：立即失败', async () => {
    let klineAttempts = 0;
    await expect(
      run((url) => {
        if (url.startsWith('https://qt.gtimg.cn/q=')) return text(quoteText);
        klineAttempts++;
        return text('not found', 404);
      }),
    ).rejects.toThrow('上游 HTTP 404');
    expect(klineAttempts).toBe(1);
  });

  it('网络失败保留底层原因代码，便于区分 DNS、连接与超时', async () => {
    dir = await mkdtemp(join(tmpdir(), 'clair-close-retry-'));
    const failMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://qt.gtimg.cn/q=')) return text(quoteText);
      const error = new TypeError('fetch failed');
      (error as TypeError & { cause?: { code: string } }).cause = { code: 'ENOTFOUND' };
      throw error;
    });
    vi.stubGlobal('fetch', failMock);
    await expect(fetchClose([stock], join(dir, 'source'), days)).rejects.toThrow(/fetch failed（ENOTFOUND）/);
  });
});
