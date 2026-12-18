import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { afterAll, beforeAll } from 'vitest';
import supertest from 'supertest';

// Supertest 自动监听通配地址，客户端却固定请求 IPv4 回环。
// 在 macOS 上，另一个监听同端口的回环服务可以收到这样的测试请求。
// 每个测试文件仅启动一个 IPv4 回环服务。每个请求使用独立的真实 Express 入口。
// 测试标识在进入应用前移除，响应必须带回同一个标识。
const handlers = new Map<string, RequestListener>();
const header = 'x-clair-test-request';
const server = createServer((req, res) => {
  const key = String(req.headers[header]);
  const handler = handlers.get(key);
  if (!handler) {
    res.writeHead(400).end();
    return;
  }
  delete req.headers[header];
  res.setHeader(header, key);
  handler(req, res);
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

afterAll(async () => {
  handlers.clear();
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  await closed;
});

export default function request(app: RequestListener) {
  if (!server.listening) throw Error('测试服务器尚未启动');
  const id = randomUUID();
  handlers.set(id, app);
  return supertest.agent(server).set(header, id).use((test) => {
    (test as supertest.Test).expect(header, id);
  });
}
