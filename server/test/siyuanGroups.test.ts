import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import type { SiyuanNotebook } from '../src/types.js';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'hub-siyuan-groups-'));
const originalDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = dataDir;
const { db, store } = await import('../src/db.js');
const { registerApplication } = await import('../src/application.js');

interface FakeCall {
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

const openNotebooks: SiyuanNotebook[] = [
  { id: 'nb-work', name: '工作笔记', closed: false },
  { id: 'nb-life', name: '生活笔记', closed: false },
];
const openGroups = openNotebooks.map(({ id, name }) => ({ id, name }));
const closedNotebook: SiyuanNotebook = { id: 'nb-closed', name: '已关闭笔记', closed: true };

const calls: FakeCall[] = [];
let notebooks: SiyuanNotebook[] = [...openNotebooks, closedNotebook];
let failWith: 'http' | 'code' | 'drop' | null = null;
const createdDocs: Array<{ notebook: string; id: string; title: string; markdown: string }> = [];

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const remote = createServer(async (request, response) => {
  const url = request.url ?? '';
  const body = await readBody(request);
  calls.push({ url, authorization: request.headers.authorization, body });
  if (failWith === 'drop') {
    response.destroy();
    return;
  }
  if (failWith === 'http') {
    response.writeHead(500).end();
    return;
  }
  if (failWith === 'code') {
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ code: -1, msg: '模拟思源故障' }));
    return;
  }
  let data: unknown;
  switch (url) {
    case '/api/notebook/lsNotebooks':
      data = { notebooks };
      break;
    case '/api/filetree/getIDsByHPath': {
      const doc = createdDocs.find((item) => item.notebook === body.notebook && `/${item.title}` === body.path);
      data = doc ? [doc.id] : [];
      break;
    }
    case '/api/filetree/createDocByParent': {
      const title = (body.title as { text: string }).text;
      createdDocs.push({ notebook: String(body.notebook), id: String(body.id), title, markdown: String(body.markdown) });
      data = { id: body.id };
      break;
    }
    case '/api/filetree/getPathByID': {
      const doc = createdDocs.find((item) => item.id === body.id);
      data = doc ? { notebook: doc.notebook, path: `/${doc.id}.sy` } : null;
      break;
    }
    case '/api/export/exportMdContent': {
      const doc = createdDocs.find((item) => item.id === body.id)!;
      data = { hPath: `/${doc.title}`, content: doc.markdown };
      break;
    }
    default:
      response.writeHead(404).end();
      return;
  }
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 0, data }));
});

let app: FastifyInstance;
let appOrigin: string;
let remoteUrl: string;

before(async () => {
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const remoteAddress = remote.address();
  assert.ok(remoteAddress && typeof remoteAddress === 'object');
  remoteUrl = `http://127.0.0.1:${remoteAddress.port}`;

  app = Fastify();
  await app.register(registerApplication, { port: 0 });
  appOrigin = await app.listen({ host: '127.0.0.1', port: 0 });
});

beforeEach(() => {
  calls.length = 0;
  createdDocs.length = 0;
  notebooks = [...openNotebooks, closedNotebook];
  failWith = null;
  db.prepare('DELETE FROM settings').run();
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM repos').run();
});

after(async () => {
  await app.close();
  await new Promise<void>((resolve, reject) => remote.close((error) => error ? reject(error) : resolve()));
  db.close();
  if (originalDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

function sameOrigin() {
  return { host: new URL(appOrigin).host, origin: appOrigin };
}

function seedSavedSettings(groups = [openGroups[1], openGroups[0]]) {
  store.setSettings({
    siyuanUrl: remoteUrl,
    siyuanToken: 'saved-token',
    siyuanGroups: JSON.stringify(groups),
    plannerPrompt: '保留其他设置',
  });
}

test('连续 GET /api/siyuan/groups 只读本地设置，不访问远端也不写库', async () => {
  seedSavedSettings();
  const before = store.getAllSettings();

  const first = await app.inject({ method: 'GET', url: '/api/siyuan/groups', headers: sameOrigin() });
  const second = await app.inject({ method: 'GET', url: '/api/siyuan/groups', headers: sameOrigin() });

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.deepEqual(first.json(), { baseUrl: remoteUrl, groups: [openGroups[1], openGroups[0]] });
  assert.deepEqual(second.json(), first.json());
  assert.deepEqual(store.getAllSettings(), before);
  assert.equal(calls.length, 0);
});

test('已配置 Token 但未保存分组时 GET 同样不自动拉取或落盘', async () => {
  store.setSettings({ siyuanUrl: remoteUrl, siyuanToken: 'saved-token' });
  const before = store.getAllSettings();

  const response = await app.inject({ method: 'GET', url: '/api/siyuan/groups', headers: sameOrigin() });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { baseUrl: remoteUrl, groups: [] });
  assert.deepEqual(store.getAllSettings(), before);
  assert.equal(calls.length, 0);
});

test('POST /api/siyuan/groups/discover 只返回打开的笔记本且不写设置或绑定', async () => {
  seedSavedSettings([]);
  store.createRepo({ id: 'repo-1', name: '仓库', path: dataDir });
  const task = store.createTask({ repoId: 'repo-1', title: '未分组任务', requirement: '测试' });
  const before = store.getAllSettings();
  const beforeBinding = store.getSiyuanBinding(task.id);

  const response = await app.inject({
    method: 'POST', url: '/api/siyuan/groups/discover', headers: sameOrigin(),
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { baseUrl: remoteUrl, groups: openGroups });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/notebook/lsNotebooks');
  assert.equal(calls[0].authorization, 'Token saved-token');
  assert.deepEqual(store.getAllSettings(), before);
  assert.deepEqual(store.getSiyuanBinding(task.id), beforeBinding);
});

test('discover 支持首次配置的临时连接参数且成功或失败均不持久化', async () => {
  store.setSettings({ plannerPrompt: '保留其他设置' });
  const before = store.getAllSettings();
  const changesBefore = db.prepare('SELECT total_changes() AS count').get();

  const ok = await app.inject({
    method: 'POST',
    url: '/api/siyuan/groups/discover',
    headers: sameOrigin(),
    payload: { siyuanUrl: `${remoteUrl}/`, siyuanToken: 'fresh-token' },
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { baseUrl: remoteUrl, groups: openGroups });
  assert.equal(calls[0].authorization, 'Token fresh-token');
  assert.deepEqual(store.getAllSettings(), before);

  failWith = 'code';
  const failed = await app.inject({
    method: 'POST',
    url: '/api/siyuan/groups/discover',
    headers: sameOrigin(),
    payload: { siyuanUrl: remoteUrl, siyuanToken: 'another-unsaved-token' },
  });
  assert.equal(failed.statusCode, 502);
  assert.match(failed.json().error, /模拟思源故障/);
  assert.deepEqual(store.getAllSettings(), before);
  assert.deepEqual(db.prepare('SELECT total_changes() AS count').get(), changesBefore);
});

test('discover 在远端 HTTP 错误或无法连接时不写库', async () => {
  seedSavedSettings([]);
  const before = store.getAllSettings();

  failWith = 'http';
  const httpError = await app.inject({
    method: 'POST', url: '/api/siyuan/groups/discover', headers: sameOrigin(), payload: {},
  });
  assert.equal(httpError.statusCode, 502);
  assert.deepEqual(store.getAllSettings(), before);

  failWith = 'drop';
  const dropped = await app.inject({
    method: 'POST', url: '/api/siyuan/groups/discover', headers: sameOrigin(), payload: {},
  });
  assert.equal(dropped.statusCode, 502);
  assert.deepEqual(store.getAllSettings(), before);
});

test('discover 校验参数类型、连接配置及同源来源', async () => {
  seedSavedSettings([]);
  const before = store.getAllSettings();

  for (const payload of [[], { siyuanUrl: 6806 }, { siyuanToken: null }, { siyuanToken: '' },
    { siyuanUrl: 'http://example.com', siyuanToken: '临时值' }, { siyuanGroups: '[]' }]) {
    const bad = await app.inject({
      method: 'POST', url: '/api/siyuan/groups/discover', headers: sameOrigin(), payload,
    });
    assert.equal(bad.statusCode, 400, JSON.stringify(payload));
  }
  const forbidden = await app.inject({
    method: 'POST', url: '/api/siyuan/groups/discover', headers: { origin: 'https://evil.test' }, payload: {},
  });
  assert.equal(forbidden.statusCode, 403);
  assert.equal(calls.length, 0);
  assert.deepEqual(store.getAllSettings(), before);
});

test('discover 更换地址但未提供 Token 时拒绝请求，同一规范地址可继续使用已存连接', async () => {
  seedSavedSettings([]);
  const before = store.getAllSettings();

  const changed = await app.inject({
    method: 'POST',
    url: '/api/siyuan/groups/discover',
    headers: sameOrigin(),
    payload: { siyuanUrl: `${remoteUrl}/another-instance` },
  });
  assert.equal(changed.statusCode, 400);
  assert.match(changed.json().error, /同时提供对应的 API Token/);
  assert.equal(calls.length, 0);

  const same = await app.inject({
    method: 'POST',
    url: '/api/siyuan/groups/discover',
    headers: sameOrigin(),
    payload: { siyuanUrl: `${remoteUrl}/` },
  });
  assert.equal(same.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, 'Token saved-token');
  assert.deepEqual(store.getAllSettings(), before);
});

test('批量推送未分组任务仍使用已保存的首个分组', async () => {
  seedSavedSettings([openGroups[1], openGroups[0]]);
  store.createRepo({ id: 'repo-1', name: '仓库', path: dataDir });
  const task = store.createTask({ repoId: 'repo-1', title: '未分组任务', requirement: '推送内容' });

  const response = await app.inject({
    method: 'POST',
    url: '/api/siyuan/batchSync',
    headers: sameOrigin(),
    payload: { repoId: 'repo-1', direction: 'push', taskIds: [task.id] },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { results: [{ taskId: task.id, status: 'success' }] });
  assert.equal(createdDocs.length, 1);
  assert.equal(createdDocs[0].notebook, openGroups[1].id);
  assert.equal(store.getSiyuanBinding(task.id)?.notebookId, openGroups[1].id);
});
