import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Express } from 'express';
import { beforeAll, afterAll } from 'vitest';
import type { Response } from 'supertest';

// 每个测试套件仅分配一个回环端口，给首个异常留下可定位的响应信息。
export function localTestServer(app: Express, label: string) {
  const server = createServer((req, res) => {
    res.setHeader('X-Clair-Fixture', label);
    app(req, res);
  });
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });
  afterAll(async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    await closed;
  });
  return server;
}

export function shape(response: Response) {
  return JSON.stringify({
    fixture: response.headers['x-clair-fixture'],
    status: response.status,
    type: response.type,
    keys: Object.keys(response.body ?? {}),
    data: Object.keys(response.body?.data ?? {}),
    retryAfter: response.headers['retry-after'],
    date: response.headers.date,
  });
}
