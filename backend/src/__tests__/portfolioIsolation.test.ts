/**
 * 组合本地单用户隔离契约测试（D80 补充裁决，2026-12-09）
 *
 * 验证三件事：
 * 1. 不同 JWT 用户的组合互不可见（列表过滤 + 详情 404）
 * 2. 客户端传入 userId / ownerId 无法越权读取或创建到他人名下
 * 3. 无 token（强制鉴权）→ 401；另一具名用户 token 也看不到具名用户的组合
 *
 * 判定标准：任一条失败即隔离失效。
 * 注意：portfolio 是进程内 Map（重启即失），测试用独立 JWT sub 避免互相污染。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from './helpers/localRequest';
import { app } from '../app';
import { signAccessToken } from '../middleware/auth';

function tokenFor(sub: string): string {
  return signAccessToken({ sub, email: `${sub}@local.test`, roles: ['user'] });
}

describe('组合本地单用户隔离（D80）', () => {
  const userA = `iso-a-${Date.now()}`;
  const userB = `iso-b-${Date.now()}`;
  let tokenA: string;
  let tokenB: string;
  let portfolioAId: number;

  beforeAll(() => {
    tokenA = tokenFor(userA);
    tokenB = tokenFor(userB);
  });

  it('用户 A 创建组合，ownerId 来自 JWT 而非客户端传参', async () => {
    const res = await request(app)
      .post('/api/portfolio')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: '隔离测试A', cashBalance: 100000, userId: userB, ownerId: userB });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // 关键：即使客户端传了 userId=userB，创建者仍是 userA
    expect(res.body.data.ownerId).toBe(userA);
    expect(res.body.data.ownerId).not.toBe(userB);
    portfolioAId = res.body.data.id;
  });

  it('用户 B 的列表不含用户 A 的组合', async () => {
    const res = await request(app)
      .get('/api/portfolio')
      .set('Authorization', `Bearer ${tokenB}`);

    expect(res.status).toBe(200);
    const ids = res.body.data.portfolios.map((p: { id: number }) => p.id);
    expect(ids).not.toContain(portfolioAId);
  });

  it('用户 B 直接按 id 读用户 A 的组合 → 404（不泄露存在性）', async () => {
    const res = await request(app)
      .get(`/api/portfolio/${portfolioAId}`)
      .set('Authorization', `Bearer ${tokenB}`);

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('跨用户写操作同样被拒绝：B 不能给 A 的组合加持仓', async () => {
    const res = await request(app)
      .post(`/api/portfolio/${portfolioAId}/positions`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ symbol: '600519', name: '贵州茅台', quantity: 100, costPrice: 1680 });

    expect(res.status).toBe(404);
  });

  it('跨用户通过 query 传 userId 仍不能读取 A 的组合', async () => {
    const res = await request(app)
      .get(`/api/portfolio/${portfolioAId}?userId=${encodeURIComponent(userA)}`)
      .set('Authorization', `Bearer ${tokenB}`);

    expect(res.status).toBe(404);
  });

  it('无 token 访问 /api/portfolio → 401（S4 强制鉴权）', async () => {
    const res = await request(app).get('/api/portfolio');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('另一具名用户的组合列表看不到 userA 的组合', async () => {
    const userC = `iso-c-${Date.now()}`;
    const res = await request(app)
      .get('/api/portfolio')
      .set('Authorization', `Bearer ${tokenFor(userC)}`);
    expect(res.status).toBe(200);
    const ids = res.body.data.portfolios.map((p: { id: number }) => p.id);
    expect(ids).not.toContain(portfolioAId);
  });
});
