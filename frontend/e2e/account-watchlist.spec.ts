import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('同一浏览器切换账号后不显示上一个人的自选，也不自动上传。版本冲突保留两端', async ({
  context,
  page,
}) => {
  let writes = 0;
  const revision = 'c'.repeat(64);
  await context.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/api/watchlist/sync') {
      writes++;
      expect(req.headers()['if-match']).toBe('"' + revision + '"');
      expect(req.headers().authorization).toBe('Bearer fixture-B');
      expect(req.postData()).toContain('乙的自选');
      expect(req.postData()).not.toContain('甲的自选');
      await route.fulfill({ status: 412, json: { success: false } });
    } else if (path === '/api/watchlist') {
      await route.fulfill({
        json: {
          success: true,
          data: {
            ownerId: 'B',
            revision,
            watchlist: [{ name: '乙的远端', symbol: '600000.SH' }],
            groups: [],
          },
        },
      });
    } else await route.fulfill({ status: 502, body: '' });
  });
  await context.addInitScript(() => {
    if (localStorage.getItem('clair_auth_token')) return;
    const make = (name: string, symbol: string) =>
      JSON.stringify([
        {
          id: 'default',
          name: '默认分组',
          stocks: [{ symbol, name, market: 'SH', sortIndex: 0, groupId: 'default' }],
        },
      ]);
    localStorage.setItem('astock_watchlist_v2', make('匿名旧记录', '600001.SH'));
    localStorage.setItem('astock_watchlist_v2:user:A', make('甲的自选', '600519.SH'));
    localStorage.setItem('astock_watchlist_v2:user:B', make('乙的自选', '601318.SH'));
    localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'A', nickname: '甲' }));
    localStorage.setItem('clair_auth_token', 'fixture-A');
  });
  await page.goto('/watchlist');
  const content = page.locator('.watchlist-page');
  await expect(content).toContainText('甲的自选', { timeout: 20000 });
  const other = await context.newPage();
  await other.goto('/watchlist');
  await other.evaluate(() => {
    localStorage.setItem('clair_auth_token', 'fixture-B');
    localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'B', nickname: '乙' }));
  });
  await expect(content).toContainText('乙的自选');
  await expect(content).not.toContainText('甲的自选');
  await expect(content).not.toContainText('匿名旧记录');
  await page.getByRole('button', { name: '对比自选' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('乙的远端');
  await expect(dialog).toContainText('乙的自选');
  expect(writes).toBe(0);
  await dialog.getByRole('button', { name: '用本机清单替换账号自选' }).click();
  await expect(dialog).toContainText('两份自选均已保留');
  expect(writes).toBe(1);
  await page.reload();
  await expect(content).toContainText('乙的自选');
  await expect(content).not.toContainText('甲的自选');
  expect(await page.evaluate(() => localStorage.getItem('astock_watchlist_v2:user:A'))).toContain(
    '甲的自选',
  );
});

test('本机自选删空需明确确认，刷新不再读回已删股票', async ({ page }) => {
  let posts = 0,
    reads = 0;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/watchlist/sync') {
      posts++;
      expect(route.request().postDataJSON().groups[0].stocks).toEqual([]);
      return route.fulfill({ json: { success: true, synced: 0, failed: 0 } });
    }
    if (path === '/api/watchlist') {
      reads++;
      return route.fulfill({
        json: {
          success: true,
          data: {
            ownerId: 'C',
            revision: 'e'.repeat(64),
            watchlist: [{ name: '待移除股票', symbol: '600000.SH' }],
            groups: [],
          },
        },
      });
    }
    await route.fulfill({ status: 502, body: '' });
  });
  await page.addInitScript(() => {
    if (localStorage.getItem('clair_auth_token')) return;
    localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'C' }));
    localStorage.setItem('clair_auth_token', 'fixture-C');
    localStorage.setItem(
      'astock_watchlist_v2:user:C',
      JSON.stringify([{ id: 'default', name: '默认分组', stocks: [] }]),
    );
  });
  await page.goto('/watchlist');
  await page.getByRole('button', { name: '对比自选' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('待移除股票');
  const confirm = dialog.getByRole('button', { name: '确认清空账号自选' });
  await expect(confirm).toBeDisabled();
  expect(posts).toBe(0);
  await dialog.getByRole('checkbox').check();
  await confirm.click();
  await expect(dialog).toContainText('已按本机清单更新账号自选');
  await page.reload();
  await expect(page.getByRole('button', { name: '对比自选' })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  expect(
    await page.evaluate(() => localStorage.getItem('astock_watchlist_restore_marker_v1:user:C')),
  ).toBe('1');
  expect(posts).toBe(1);
  expect(reads).toBe(1);
});

test('登录后匿名原件保持独立，显式选文件时只追加不重复的本机记录，取消与重载均不上传', async ({page,context})=>{
  let writes = 0;
  await context.route('**/api/**', async route=>{
    const req = route.request();
    if (new URL(req.url()).pathname.startsWith('/api/watchlist') && req.method() !== 'GET') writes++;
    await route.fulfill({status:502,body:''});
  });
  await context.addInitScript(()=>{
    if(localStorage.getItem('clair_auth_token')) return;
    localStorage.setItem('clair_auth_user',JSON.stringify({id:'B'}));
    localStorage.setItem('clair_auth_token','fixture-B');
    const make = (name:string,symbol:string) => JSON.stringify([{id:'default',name:'默认分组',stocks:[{name,symbol}]}]);
    localStorage.setItem('astock_watchlist_v2:user:B',make('本机原件','600519.SH'));
    localStorage.setItem('astock_watchlist_v2',make('匿名私有原件','600001.SH'));
  });
  await page.goto('/watchlist');
  const upload = page.getByLabel('选择匿名自选文件');
  await expect(upload).toBeAttached({timeout:20000});
  await expect(page.locator('body')).not.toContainText('匿名私有原件');
  const file = {name:'guest.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify([
    {name:'访客',stocks:[{name:'重复',symbol:'600519'},{name:'新标的',symbol:'000858.SZ'}]}
  ]))};
  await upload.setInputFiles(file);
  const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('跳过重复 1 只');
  await expect(dialog).toContainText('新标的');
  await dialog.getByRole('button',{name:/取\s*消/}).click();
  await expect(dialog).toBeHidden();
  const local = () => page.evaluate(()=>localStorage.getItem('astock_watchlist_v2:user:B'));
  expect(await local()).not.toContain('新标的');
  await upload.setInputFiles(file);
  await page.getByRole('button',{name:'确认仅加入本机'}).click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(upload).toBeAttached();
  expect(await local()).toContain('本机原件');
  expect(await local()).toContain('新标的');
  expect(await local()).not.toContain('重复');
  expect(await page.evaluate(()=>localStorage.getItem('astock_watchlist_v2'))).toContain('匿名私有原件');
  expect(writes).toBe(0);
});

test('首个组合接受零现金，持仓缺价时保留原文，过期写入保留编辑稿',async({page,context})=>{
  let created=false, edits=0;
  const revision='d'.repeat(64);
  await context.addInitScript(()=>{
    localStorage.setItem('clair_auth_user',JSON.stringify({id:'portfolio-A'}));
    localStorage.setItem('clair_auth_token','fixture-portfolio-A');
  });
  await context.route('**/api/**',async route=>{
    const request=route.request();
    const path=new URL(request.url()).pathname;
    if(!path.startsWith('/api/portfolio'))return route.fulfill({status:502,body:''});
    expect(request.headers().authorization).toBe('Bearer fixture-portfolio-A');
    const send=(data:unknown)=>route.fulfill({json:{success:true,data}});
    if(path==='/api/portfolio' && request.method()==='POST'){
      expect(request.postDataJSON()).toMatchObject({name:'手动组合',cashBalance:0});
      created=true;
      return send({id:1});
    }
    if(path==='/api/portfolio')return send({portfolios:created?[{id:1}]:[]});
    if(request.method()==='PUT'){
      edits++;
      expect(request.headers()['if-match']).toBe(JSON.stringify(revision));
      expect(request.postDataJSON().notes).toEqual('不能丢的草稿');
      return route.fulfill({status:412,json:{success:false,code:'REVISION_CONFLICT'}});
    }
    return send({id:1,name:'手动组合',cashBalance:0,revision,totalValue:null,totalMarketValue:null,
      totalProfit:null,totalProfitPercent:null,allocation:[],positions:[{
        symbol:'600519.SH',name:'甲的标的',quantity:100,costPrice:20,notes:'原件',
        currentPrice:null,marketValue:null,profit:null,profitPercent:null,weight:null,
      }]});
  });
  await page.goto('/portfolio');
  await page.getByLabel('组合名称').fill('手动组合');
  await page.getByLabel('初始现金（元）').fill('0');
  await page.getByRole('button',{name:'创建组合'}).click();
  await expect(page.getByText(/部分持仓缺少当日价格/)).toBeVisible();
  await page.getByRole('button',{name:'编辑甲的标的持仓'}).click();
  const modal=page.getByRole('dialog');
  await modal.locator('textarea').fill('不能丢的草稿');
  await modal.getByRole('button',{name:'保存持仓'}).click();
  await expect(page.getByText(/资料版本已变化/)).toBeVisible();
  await expect(modal.locator('textarea')).toHaveValue('不能丢的草稿');
  expect(edits).toBe(1);
});
