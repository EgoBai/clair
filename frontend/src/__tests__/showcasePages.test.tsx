import { readFileSync } from 'node:fs';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiStatusNotice, NotDeployedBanner } from '../components/Common/ApiStatusNotice';
import { showcaseEntries } from '../../scripts/showcasePages';
import { ROUTE_PATHS } from '../routes/paths';

const mode = vi.hoisted(() => ({ showcase: false }));
vi.mock('../config/apiBase', () => ({
  get IS_SHOWCASE() { return mode.showcase; },
}));
vi.mock('../services/apiGateway', () => ({
  clearNotDeployed: vi.fn(),
  snapshotNotDeployed: () => [{ at: Date.now(), endpoint: '/api/market/summary' }],
  subscribeNotDeployed: () => () => {},
}));

afterEach(() => { cleanup(); mode.showcase = false; });

it('展示构建只展开路由表中的固定入口，保留首页、动态路径与未知地址的兜底', async () => {
  const routes = readFileSync('src/routes/index.tsx', 'utf8');
  const staticPaths = [...Object.values(ROUTE_PATHS), '/home', '/index']
    .filter(route => route !== '/' && !route.includes(':')).map(route => route.slice(1));
  const shell = readFileSync('index.html', 'utf8');
  const pages = await showcaseEntries(shell, routes);
  expect(Array.from(pages.keys()).sort()).toEqual(staticPaths.map(path => path + '/index.html').sort());
  expect(pages.has('backtest/index.html')).toBe(true);
  expect(pages.has('compare/index.html')).toBe(true);
  expect(pages.has('stocks/:symbol/index.html')).toBe(false);
  for (const route of staticPaths) {
    const html = pages.get(route + '/index.html')!;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.querySelector('meta[name="clair-static-route"]')?.getAttribute('content')).toBe(route);
    expect(doc.querySelector('#root')).not.toBeNull();
    expect(doc.querySelector('script[type="module"]')?.getAttribute('src')).toBe('/src/main.tsx');
  }
});

it('保留嵌套路由前缀，排除注释、通配符和参数路径', async () => {
  const pages = await showcaseEntries('<title>Clair</title>', '<Routes>{/*<Route path="ghost"/>*/}<Route path="a"><Route path="b"/><Route path=":id"><Route path="detail"/></Route><Route path="*"/></Route></Routes>');
  expect(Array.from(pages.keys())).toEqual(['a/index.html', 'a/b/index.html']);
});

it('缺失标题或路由、路径越界、无法识别的新路由均明确失败', async () => {
  await expect(showcaseEntries('<html></html>', '')).rejects.toThrow('标题');
  await expect(showcaseEntries('<title></title>', '<Routes/>')).rejects.toThrow('固定路由');
  await expect(showcaseEntries('<title></title>', '<Route path="../outside" />')).rejects.toThrow('无效');
  await expect(showcaseEntries('<title></title>', '<Route path={dynamic} />')).rejects.toThrow('表达式');
});

it.each([true, false])('展示站=%s，整页与模块不能混淆静态站和轻量后端', (showcase) => {
  mode.showcase = showcase;
  render(
    <MemoryRouter>
      <NotDeployedBanner />
      <ApiStatusNotice status={{ kind: 'not-deployed', endpoint: '/api/etf/list' }} moduleName="ETF" onRetry={() => {}} />
      <ApiStatusNotice status={{ kind: 'not-deployed' }} compact onRetry={() => {}} />
    </MemoryRouter>,
  );
  for (const notice of [screen.getByTestId('not-deployed-banner'), screen.getAllByTestId('api-status-notice')[0]]) {
    const copy = notice.textContent;
    expect(copy).toContain(showcase ? '静态展示站' : 'Cloudflare Worker');
    expect(copy).not.toContain(showcase ? 'Cloudflare Worker' : '静态展示站');
    expect(copy).toContain('完整后端');
    expect(copy).toContain('/api/');
  }
  expect(screen.queryAllByRole('button')).toHaveLength(showcase ? 0 : 2);
});

it('静态站仍区分收到空数据和实际服务错误', () => {
  mode.showcase = true;
  render(<>
    <ApiStatusNotice status={{ kind: 'unavailable', httpStatus: 200 }} />
    <ApiStatusNotice status={{ kind: 'failed', httpStatus: 503 }} onRetry={() => {}} />
  </>);
  expect(screen.getByText('暂无数据')).toBeTruthy();
  expect(screen.getByText('该模块请求失败')).toBeTruthy();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByText(/静态展示站/)).toBeNull();
});
