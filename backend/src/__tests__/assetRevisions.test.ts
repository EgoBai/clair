import express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from './helpers/localRequest';
import alerts, { getAlertRules, getAlertHistory } from '../api/alerts';
import portfolio from '../api/portfolio';
import { notificationService } from '../services/notification/service';
import notifications from '../api/notifications';
import { signAccessToken } from '../middleware/auth';

const mock = vi.hoisted(() => ({ quote: vi.fn() }));
vi.mock('../db/dbFactory', () => ({
  db: { getStockBySymbol: async () => ({ id: 1 }), getLatestDailyQuote: mock.quote, getAllLatestQuotes: async () => [] },
}));

const app = express();
app.use(express.json());
app.use('/api', alerts, portfolio);
app.use('/api/notifications', notifications);
const token = (sub: string) => 'Bearer ' + signAccessToken({ sub, email: sub + '@local.test', roles: ['user'] });
const a = token('local-a'), b = token('local-b');
const as = (owner: string) => ({ Authorization: owner });
const create = (owner: string) => request(app).post('/api/alerts').set(as(owner)).send({
  symbol: '600519.SH', alertType: 'price_above', threshold: 10,
});
const check = (owner: string) => request(app).post('/api/alerts/check').set(as(owner));

describe('账号与写入版本', () => {
  beforeEach(() => {
    notificationService.clear();
    getAlertRules().clear();
    getAlertHistory().length = 0;
    mock.quote.mockReset().mockResolvedValue({ closePrice: 11 });
  });
  it('手工检查仅扫描调用者。另一账号的规则和历史不变化', async () => {
    const other = await create(b);
    const mine = await create(a);
    expect(mine.status).toBe(201);
    const response = await check(a);
    expect(response.body.data.checked).toBe(1);
    expect(response.body.data.alerts.map((r: {id:number}) => r.id)).toEqual([mine.body.data.id]);
    expect(getAlertRules().get(other.body.data.id)?.isTriggered).toBe(false);
    expect(getAlertHistory().map(h => String(h.userId))).toEqual(['local-a']);
  });
  it('完整保留字符串属主。数字形式和前导零分别属于不同账号', async () => {
    expect((await create(token('007'))).body.data.userId).toBe('007');
    expect((await check(token('7'))).body.data.checked).toBe(0);
  });
  it('查行情时删除规则，迟到结果不能复活规则或追加历史', async () => {
    const r = (await create(a)).body.data;
    let resume!: (quote: object) => void;
    const wait = new Promise<object>(resolve => { resume = resolve; });
    mock.quote.mockReturnValueOnce(wait);
    const pending = check(a).then(x => x);
    await vi.waitFor(() => expect(mock.quote).toHaveBeenCalledTimes(1));
    const del = await request(app).delete('/api/alerts/' + r.id).set(as(a)).set('If-Match', '"' + r.revision + '"');
    resume({ closePrice: 11 });
    expect(del.status).toBe(200);
    expect((await pending).body.data.triggered).toBe(0);
    expect(getAlertRules().size).toBe(0);
    expect(getAlertHistory()).toEqual([]);
  });
  it('同一版本的两次加仓只能成功一次，零现金原样保留', async () => {
    const r = (await request(app).post('/api/portfolio').set(as(a)).send({ name: 'A', cashBalance: 0 })).body.data;
    const url = '/api/portfolio/' + r.id + '/positions';
    const post = () => request(app).post(url).set(as(a)).set('If-Match', '"' + r.revision + '"')
      .send({ symbol: '600519.SH', name: 'A', quantity: 1, costPrice: 10 });
    const both = await Promise.all([post(), post()]);
    expect(both.map(x => x.status).sort()).toEqual([200, 412]);
    expect(r.cashBalance).toBe(0);
    expect((await request(app).delete('/api/portfolio/' + r.id).set(as(b))).status).toBe(404);
    expect((await request(app).delete('/api/portfolio/' + r.id).set(as(a))).status).toBe(428);
  });
  it('旧版偏好不能覆盖新版本。缺失字段沿用旧值', async () => {
    const url = '/api/notifications/user/me/preferences';
    const {headers} = await request(app).get(url).set(as(a));
    const update = (flag: boolean) => request(app).put(url).set(as(a))
      .set('If-Match', headers.etag || '"missing"').send({ globalEnabled: flag });
    const first = await update(false);
    expect(first.status).toBe(200);
    expect((await update(true)).status).toBe(412);
    expect(first.body.data.subscriptions).toBeDefined();
    expect((await request(app).get(url).set(as(b))).body.data.globalEnabled).toBe(true);
  });
  it('清空时不能删掉对比之后新收到的通知', async () => {
    const url = '/api/notifications/user/me';
    const snapshot = await request(app).get(url).set(as(a));
    const created = await request(app).post('/api/notifications').set(as(a)).send({ type: 'system', title: 'new', body: '1' });
    expect(created.status).toBe(201);
    const stale = await request(app).delete(url + '/clear').set(as(a)).set('If-Match', snapshot.headers.etag || '"missing"');
    expect(stale.status).toBe(412);
    expect((await request(app).get(url).set(as(a))).body.data).toHaveLength(1);
  });
});

it('传输使用 IPv4 回环，匿名访问私有资源确实进入指定服务',async()=>{
  const target = express();
  target.get('/api/watchlist',(req,res)=>res.status(401).json({address:req.socket.localAddress, fixture:'target'}));
  const result = await request(target).get('/api/watchlist');
  expect(result.status).toBe(401);
  expect(result.body).toEqual({address:'127.0.0.1',fixture:'target'});
  expect(result.headers['x-clair-test-request']).toBeTruthy();
});

it('社区写入绑定登录账号，不能通过删除主评论一并删除其他人的回复', async()=>{
  const site = express();
  site.use(express.json());
  site.use('/api',(await import('../api/social')).default);
  const url='/api/social/comments';
  const post=(auth:string,parentId?:number)=>request(site).post(url).set(as(auth))
    .send({stockSymbol:'600519.SH',content:'fixture',userId:7,parentId});
  await request(site).post(url).send({}).expect(401);
  const first = await post(a);
  expect(first.status).toBe(201);
  const id = first.body.data.id;
  await request(site).post(url+'/'+id+'/like').set(as(b)).send({userId:7}).expect(200);
  const other = await post(b,id);
  expect(other.status).toBe(201);
  await request(site).delete(url+'/'+id+'?userId=7').set(as(b)).expect(403);
  await request(site).delete(url+'/'+id).set(as(a)).expect(409);
  const list = await request(site).get(url);
  expect(list.body.data.comments[0]).not.toHaveProperty('likedBy');
  expect(list.body.data.comments[0]).not.toHaveProperty('userId');
  const replies = await request(site).get(url+'/'+id+'/replies');
  expect(replies.body.data.replies).toHaveLength(1);
  expect(replies.body.data.replies[0]).not.toHaveProperty('likedBy');
});
