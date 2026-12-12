import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'hub-local-origin-'));
const originalDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = dataDir;
const { db, store } = await import('../src/db.js');
const { registerApplication } = await import('../src/application.js');

const app = Fastify();
const foreignOrigin = 'https://example.test';
const worker = {
  id: 'local-origin-worker', name: '同源测试工人', engine: 'custom', commandPath: 'node', model: '',
  permission: 'read-only', maxConcurrency: 1, extraArgs: [], envVars: {}, systemPrompt: '',
};
let localOrigin: string;
let localHost: string;

before(async () => {
  // 模拟启动入口在父级实例先注册 CLI 模型接口的顺序。
  app.get('/api/cli/models', async () => []);
  await app.register(registerApplication, { port: 0 });
  localOrigin = await app.listen({ host: '127.0.0.1', port: 0 });
  localHost = new URL(localOrigin).host;
});

after(async () => {
  await app.close();
  db.close();
  if (originalDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

test('跨源读写返回 403，且工人数据不变', async () => {
  const beforeWrite = store.listWorkers();
  const headers = { host: localHost, origin: foreignOrigin };
  const written = await app.inject({ method: 'POST', url: '/api/workers', headers, payload: worker });
  assert.equal(written.statusCode, 403);
  assert.deepEqual(store.listWorkers(), beforeWrite);

  for (const url of ['/api/workers', '/api/settings', '/api/cli/models']) {
    const read = await app.inject({ method: 'GET', url, headers });
    assert.equal(read.statusCode, 403, url);
  }
});

test('同源写入正常，跨源请求不能回放已有的幂等响应', async () => {
  const headers = { host: localHost, origin: localOrigin, 'idempotency-key': 'local-origin-worker' };
  const write = { method: 'POST' as const, url: '/api/workers', payload: worker };
  const written = await app.inject({ ...write, headers });
  assert.equal(written.statusCode, 200);
  assert.equal(written.json().id, worker.id);

  const blocked = await app.inject({ ...write, headers: { ...headers, origin: foreignOrigin } });
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.headers['idempotency-replayed'], undefined);

  const replay = await app.inject({ ...write, headers });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
});

test('允许本机同源及无 Origin 请求，拒绝协议、主机或端口不匹配', async () => {
  for (const headers of [{ host: localHost, origin: localOrigin }, { host: localHost }]) {
    const response = await app.inject({ url: '/api/workers', headers });
    assert.equal(response.statusCode, 200);
  }

  const port = new URL(localOrigin).port;
  const otherPort = port === '5173' ? 5174 : 5173;
  for (const headers of [
    { host: localHost, origin: `https://${localHost}` },
    { host: localHost, origin: `http://localhost:${port}` },
    { host: localHost, origin: `http://127.0.0.1:${otherPort}` },
    { host: localHost, origin: 'null' },
    { host: `hub.test:${port}` },
  ]) {
    const response = await app.inject({ url: '/api/workers', headers });
    assert.equal(response.statusCode, 403, JSON.stringify(headers));
  }
});

test('精确豁免健康检查及 CORS 预检', async () => {
  const headers = { host: 'hub.test', origin: foreignOrigin };
  const health = await app.inject({ url: '/api/health?probe=1', headers });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().ok, true);

  const otherPath = await app.inject({ url: '/api/health/other?probe=1', headers });
  assert.equal(otherPath.statusCode, 403);

  const preflight = await app.inject({
    method: 'OPTIONS', url: '/api/workers', headers: { ...headers, 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], foreignOrigin);
});

test('跨源 WebSocket 握手在升级前返回 403', async () => {
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const handshake = request(`${localOrigin}/ws`, {
      signal: AbortSignal.timeout(5000),
      headers: {
        origin: foreignOrigin, connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13',
      },
    });
    handshake.on('response', (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    handshake.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    handshake.on('error', reject);
    handshake.end();
  });
  assert.equal(status, 403);
});

test('本机同源及无 Origin 的 WebSocket 均能收到业务事件', async () => {
  // Node.js 的 WebSocket 构造器支持通过选项传入升级请求头。
  const NodeWebSocket = WebSocket as typeof WebSocket & {
    new (url: string, options?: { headers: { origin: string } }): WebSocket;
  };
  for (const options of [{ headers: { origin: localOrigin } }, undefined]) {
    const socket = new NodeWebSocket(`${localOrigin.replace('http:', 'ws:')}/ws`, options);
    try {
      await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
      const [[message], response] = await Promise.all([
        once(socket, 'message', { signal: AbortSignal.timeout(5000) }),
        app.inject({ method: 'POST', url: '/api/workers', payload: worker }),
      ]);
      assert.equal(response.statusCode, 200);
      const event = JSON.parse(message.data);
      assert.equal(event.type, 'workers_updated');
      assert.deepEqual(event.payload, store.listWorkers());
    } finally {
      socket.close();
    }
  }
});
