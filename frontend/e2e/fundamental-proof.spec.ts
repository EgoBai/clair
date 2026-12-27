import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const folder=process.env.CLAIR_PROOF_FIXTURES;
const fixture=(name:string)=>JSON.parse(readFileSync(join(folder || 'e2e',name+'.json'),'utf8'));
const sample=folder ? fixture('high_dividend1') : fixture('fundamental-sample');
const first=sample.data.stocks[0];
const id=first.fundamentalEvidence.id;

async function setup(page:Page,change=false,missing=false) {
  await page.route('**/api/**',route=>{
    const request=route.request();
    const url=new URL(request.url());
    const match=/\/templates\/(high_dividend|low_pe_large_cap)\/run$/.exec(url.pathname);
    if (match) {
      const n=request.postDataJSON().page;
      const json=folder?fixture(match[1]+(missing?'-missing':n)):structuredClone(sample);
      if (change) {
        json.data.pagination.totalPages=2;
        if (n===2) json.data.coverage.batch='changed';
      }
      return route.fulfill({json});
    }
    if (url.pathname === '/api/screener/evidence/' + first.symbol && (!url.searchParams.has('version') || url.searchParams.get('version') === id)) {
      return route.fulfill({json:folder?fixture('high_dividend-version'):{
        success:true,dataSource:'real',data:{symbol:first.symbol,evidence:first.fundamentalEvidence},
      }});
    }
    return route.fulfill({status:502,body:''});
  });
}

for (const width of [375,768,1440]) {
  test(`筛选引用保持字段和版本 · ${width}`,async({page})=>{
    const errors:string[]=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.setViewportSize({width,height:900});
    await setup(page);
    await page.goto('/screener?template=high_dividend');
    await expect(page.getByText(/3124 \/ 5180/).first()).toBeVisible({timeout:20000});
    const button=page.getByRole('button',{name:'命中依据'}).first();
    await button.focus();
    await page.keyboard.press('Enter');
    const proof=page.getByRole('region',{name:'命中证据'});
    await expect(proof).toContainText('14.5098%');
    await proof.locator('summary').click();
    await expect(proof).toContainText('2026-12-01 除权');
    await expect(proof).toContainText('RPT_LICO_FN_CPD.SJLTZ');
    expect(await proof.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(2);
    if(folder)await proof.screenshot({animations:'disabled',path:join(folder,`proof-${width}.png`)});
    await proof.getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(id));
    const panel=page.locator('#stock-thesis');
    await panel.getByRole('button',{name:'写观点卡'}).click();
    const dialog=page.getByRole('dialog');
    await expect(dialog).toContainText(id.slice(0,12));
    await dialog.getByRole('combobox').click();
    await page.locator('.ant-select-item-option').filter({hasText:'14.5098%'}).click();
    await dialog.getByLabel('复查日').fill('2027-01-15');
    await dialog.getByLabel(/核心逻辑/).fill('核对现金分红的可持续性');
    await dialog.getByLabel(/证伪条件/).fill('实施公告被更正时重算');
    await dialog.getByRole('button',{name:'保存观点'}).click();
    await expect(panel).toContainText('14.5098%');
    await page.reload();
    await expect(panel).toContainText('2027-01-15');
    await panel.locator('summary').filter({hasText:'核对引用'}).click();
    await expect(panel).toContainText(id);
    await expect(panel).toContainText('RPT_SHAREBONUS_DET');
    await expect(panel).toContainText('5.5 + 7.1 + 2.2');
    expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(2);
    if(folder)await panel.screenshot({animations:'disabled',path:join(folder,`card-${width}.png`)});
    await page.goto('/knowledge?tab=theses');
    const link=page.getByRole('link',{name:/近一年税前股息率 14.5098%/});
    await expect(link).toHaveAttribute('href',new RegExp(id));
    await link.click();
    await expect(panel).toContainText('2027-01-15');
    expect(errors).toEqual([]);
  });
}
test('跨页证据版本变化时停止展示',async({page})=>{
  await setup(page,true);
  await page.goto('/screener?template=high_dividend');
  await expect(page.getByText(/快照已变化/)).toBeVisible({timeout:20000});
  await expect(page.getByRole('button',{name:'命中依据'})).toHaveCount(0);
});

// 传入隔离 HTTP 回放目录时附加完整模板名单与整列缺失验证。
if (folder) {
  for (const id of ['low_pe_large_cap','high_dividend']) {
    test(id+' 有值与缺值提示',async({page})=>{
      await setup(page);
      await page.goto('/screener?template='+id);
      const firstPage=fixture(id+'1');
      await expect(page.getByRole('button',{name:'命中依据'})).toHaveCount(100,{timeout:20000});
      await expect(page.getByText('共 '+firstPage.data.pagination.totalCount+' 只').last()).toBeVisible();
      await page.unrouteAll();
      await setup(page,false,true);
      await page.reload();
      await expect(page.getByText(/当日无可核验值/).first()).toBeVisible();
      await expect(page.getByRole('button',{name:'命中依据'})).toHaveCount(0);
    });
  }
}

// 流传输仅用本机回执，禁止外部模型请求。第三次验证旧接口忽略版本参数时不会放出错版答复。
test('追问固定引用要核对版本，再展示流式回复',async({page})=>{
  await setup(page);
  const requests:Array<Record<string,unknown>>=[];
  await page.route('**/api/ai/chat',route=>{
    requests.push(route.request().postDataJSON());
    if (requests.length===2) return route.fulfill({status:409,json:{success:false}});
    return route.fulfill({status:200,headers:{'X-Clair-Evidence':requests.length===1?id:'0'.repeat(64)},
      contentType:'text/event-stream',
      body:'data: '+JSON.stringify({content:requests.length===1?'测试回执':'错误版本'})+'\n\ndata: [DONE]\n\n'});
  });
  await page.goto('/stocks/'+first.symbol+'?evidence='+id+'#stock-thesis');
  await page.getByRole('button',{name:'打开 AI 助手'}).click();
  const input=page.locator('.chat-input input');
  for(const prompt of ['核查本次数据','核查旧观点','核查版本匹配']){
    await input.fill(prompt);
    await input.press('Enter');
    await expect.poll(()=>requests.some(body=>body.message===prompt)).toBe(true);
    await expect(input).toBeEnabled();
  }
  expect(requests).toHaveLength(3);
  for(const q of requests)expect(q).toMatchObject({symbol:first.symbol,evidenceId:id,stream:true});
  expect(requests[0].context).toEqual([]);
  await expect(page.getByText('核对快照 · '+id.slice(0,12))).toBeVisible();
  await expect(page.getByText('未完成核对')).toHaveCount(2);
  await expect(page.getByText(/快照已变化或版本无法核对/)).toHaveCount(2);
  await expect(page.getByText('错误版本')).toHaveCount(0);
});

for (const width of [375, 540, 541]) {
  test(`从指定版本首次到达时可直接点写观点卡，旧行情提示不溢出 · ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.clock.setFixedTime(new Date('2026-12-27T16:15:00+08:00'));
    await setup(page);
    const quote = { closePrice: 15, change: 0.15, changePercent: 1, tradeDate: '2026-12-15' };
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/stocks/' + first.symbol.slice(0, 6), async route => {
      await hold;
      await route.fulfill({
        json: { success: true, data: { symbol: first.symbol, name: '合成样本', latestQuote: quote } },
      });
    });
    await page.goto('/stocks/' + first.symbol + '?evidence=' + id + '#stock-thesis');
    await expect(page.locator('#stock-thesis')).toBeAttached();
    release();
    const stale = page.getByText(/非最新行情/).first();
    await expect(stale).toBeVisible();
    const button = page.locator('#stock-thesis').getByRole('button', { name: '写观点卡' });
    await expect(button).toBeVisible();
    const center = await button.evaluate(async el => {
      await document.fonts.ready;
      await new Promise(requestAnimationFrame);
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return { x, y, hit: el.contains(document.elementFromPoint(x, y)), theme: document.documentElement.dataset.theme };
    });
    expect(center.hit).toBe(true);
    expect(await stale.evaluate(el => {
      const text = document.createRange();
      text.selectNodeContents(el);
      return Array.from(text.getClientRects()).every(r => r.left >= 0 && r.right <= innerWidth);
    })).toBe(true);
    // Locator.click 会自动补滚动，掩盖首次到达时被顶栏遮挡的问题。
    await page.mouse.click(center.x, center.y);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
    expect(await page.locator('html').getAttribute('data-theme')).toBe(center.theme);
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
  });
}
