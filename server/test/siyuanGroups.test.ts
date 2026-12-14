import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { siyuanTaskInputDigest } from '../src/siyuan.js';
import type { SiyuanNotebook } from '../src/types.js';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'hub-siyuan-groups-'));
const originalDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = dataDir;
const legacyDb = new DatabaseSync(path.join(dataDir, 'agent-hub.db'));
legacyDb.exec(`
  CREATE TABLE task_siyuan (
    task_id TEXT NOT NULL PRIMARY KEY, base_url TEXT NOT NULL, notebook_id TEXT NOT NULL,
    doc_id TEXT, pending_create TEXT, last_pushed_digest TEXT,
    pulled_path TEXT, pulled_markdown TEXT, pulled_at TEXT,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
  )
`);
legacyDb.close();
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
let unavailableLocations = 0;
let unavailableTitles = 0;
let delayNewDocIndex = false;
let failedCreate: '异文' | '并发占用' | null = null;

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
    case '/api/notebook/createNotebook': {
      // 同一分组的并发调用都会赶在首个创建请求完成前读到旧列表。
      const id = 'nb-recreated-' + calls.filter((call) => call.url === url).length;
      await delay(30);
      const notebook = { id, name: String(body.name), closed: false };
      notebooks = [...notebooks, notebook];
      data = notebook;
      break;
    }
    case '/api/filetree/getIDsByHPath': {
      const docs = createdDocs.filter((item) => item.notebook === body.notebook && `/${item.title}` === body.path);
      data = unavailableTitles > 0 ? [] : docs.map((doc) => doc.id);
      if (unavailableTitles > 0) unavailableTitles--;
      break;
    }
    case '/api/filetree/createDocByParent': {
      const title = (body.title as { text: string }).text;
      if (failedCreate === '并发占用') {
        createdDocs.push({ notebook: String(body.notebook), id: 'concurrent-doc', title, markdown: '并发文档正文' });
        response.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ code: -1, data: { reason: 'planChanged' } }));
        return;
      }
      const markdown = failedCreate === '异文' ? '创建后的其他正文' : String(body.markdown);
      createdDocs.push({ notebook: String(body.notebook), id: String(body.id), title, markdown });
      if (delayNewDocIndex) {
        unavailableLocations = 1;
        unavailableTitles = 1;
      }
      data = { id: body.id };
      break;
    }
    case '/api/filetree/getPathByID': {
      const doc = createdDocs.find((item) => item.id === body.id);
      data = doc && unavailableLocations === 0 ? { notebook: doc.notebook, path: `/${doc.id}.sy` } : null;
      if (unavailableLocations > 0) unavailableLocations--;
      break;
    }
    case '/api/export/exportMdContent': {
      const doc = createdDocs.find((item) => item.id === body.id)!;
      data = { hPath: `/${doc.title}`, content: doc.markdown };
      break;
    }
    case '/api/block/getBlockKramdown': {
      const doc = createdDocs.find((item) => item.id === body.id)!;
      data = { id: doc.id, kramdown: doc.markdown };
      break;
    }
    case '/api/block/updateBlock': {
      const doc = createdDocs.find((item) => item.id === body.id)!;
      doc.markdown = String(body.data);
      data = null;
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
  unavailableLocations = 0;
  unavailableTitles = 0;
  delayNewDocIndex = false;
  failedCreate = null;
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

function pushTask(id: string, payload?: { force: unknown }) {
  return app.inject({ method: 'POST', url: `/api/tasks/${id}/siyuan/push`, headers: sameOrigin(), payload });
}

function batchSync(taskIds: string[], direction: 'push' | 'pull' = 'push', force?: unknown) {
  return app.inject({
    method: 'POST', url: '/api/siyuan/batchSync', headers: sameOrigin(),
    payload: { repoId: 'repo-1', direction, taskIds, force },
  });
}

test('旧表增量迁移后可保存推送摘要，写后索引可见即清除待确认记录，重复请求不写远端', async () => {
  seedSavedSettings();
  store.createRepo({ id: 'repo-1', name: '仓库', path: dataDir });
  const task = store.createTask({ repoId: 'repo-1', title: '幂等推送', requirement: '推送内容' },
    { baseUrl: remoteUrl, notebookId: openGroups[0].id });
  assert.equal(store.getSiyuanBinding(task.id)?.lastPushedInputDigest, null);
  delayNewDocIndex = true;

  const first = await pushTask(task.id);
  assert.equal(first.statusCode, 200, first.body);
  const binding = store.getSiyuanBinding(task.id);
  assert.equal(binding?.pendingCreate, null);
  assert.equal(binding?.lastPushedInputDigest, siyuanTaskInputDigest(task));
  assert.equal(binding?.docId, first.json().docId);
  const duplicate = await pushTask(task.id, { force: false });
  assert.equal(duplicate.statusCode, 200, duplicate.body);
  assert.equal(duplicate.json().docId, binding?.docId);
  assert.equal(createdDocs.length, 1);
  assert.equal(calls.filter((call) => call.url === '/api/block/updateBlock').length, 0);
});

test('单条和批量 force 校验、覆盖及 409 冲突结果符合接口契约', async () => {
  seedSavedSettings();
  store.createRepo({ id: 'repo-1', name: '仓库', path: dataDir });
  const task = store.createTask({ repoId: 'repo-1', title: '强制恢复', requirement: '推送内容' });

  for (const value of ['true', 1, null, []]) {
    assert.equal((await pushTask(task.id, { force: value })).statusCode, 400);
    assert.equal((await batchSync([task.id], 'push', value)).statusCode, 400);
  }
  assert.equal((await batchSync([task.id], 'pull', true)).statusCode, 400);
  assert.equal((await app.inject({
    method: 'POST', url: `/api/tasks/${task.id}/siyuan/pull`, headers: sameOrigin(), payload: { force: true },
  })).statusCode, 400);
  assert.equal(calls.length, 0);

  const notebook = openGroups[1].id;
  const doc = { notebook, id: 'reserved-doc', title: task.id + '-强制恢复', markdown: '已有人工修改' };
  createdDocs.push(doc);
  store.bindSiyuanTask(task.id, {
    baseUrl: remoteUrl, notebookId: notebook, docId: null, lastPushedDigest: null,
    pendingCreate: { docId: doc.id, path: '/' + doc.title, markdownDigest: '旧摘要', createdAt: task.createdAt },
  });

  const conflict = await batchSync([task.id]);
  assert.equal(conflict.statusCode, 200, conflict.body);
  assert.deepEqual(conflict.json(), { results: [{
    taskId: task.id, status: 'failed', conflict: true, conflictType: 'bodyMismatch',
    message: '上次创建的思源文档正文与操作记录不一致，请先核对',
  }] });
  assert.equal(doc.markdown, '已有人工修改');
  assert.equal((await pushTask(task.id, { force: true })).statusCode, 200);
  assert.equal(store.getSiyuanBinding(task.id)?.pendingCreate, null);
  assert.match(doc.markdown, /推送内容/);

  doc.markdown = '再次人工修改';
  const single = await pushTask(task.id);
  assert.equal(single.statusCode, 409);
  assert.equal(single.json().conflictType, 'bodyMismatch');
  const forced = await batchSync([task.id], 'push', true);
  assert.deepEqual(forced.json(), { results: [{ taskId: task.id, status: 'success' }] });
  assert.match(doc.markdown, /推送内容/);

  createdDocs.push({ ...doc, id: 'unrelated-doc', markdown: '其他文档正文' });
  const occupied = await batchSync([task.id], 'push', true);
  assert.deepEqual(occupied.json(), { results: [{
    taskId: task.id, status: 'failed', conflict: true, conflictType: 'targetOwnership',
    message: '思源中已有其他文档占用目标标题',
  }] });
  assert.equal(createdDocs[1].markdown, '其他文档正文');
  assert.equal(calls.filter((call) => call.url === '/api/block/updateBlock').length, 2);
});

test('并发批量推送按分组重建一次，后续批次可迁移保存的旧绑定', async () => {
  seedSavedSettings(openGroups);
  notebooks = [closedNotebook];
  store.createRepo({ id: 'repo-1', name: '仓库', path: dataDir });
  const tasks = Array.from({ length: 7 }, (_, index) => {
    const group = openGroups[index === 2 || index === 4 ? 1 : 0];
    const task = store.createTask({ repoId: 'repo-1', title: '已绑定任务 ' + index, requirement: '推送内容' });
    store.bindSiyuanTask(task.id, {
      baseUrl: remoteUrl, notebookId: group.id, docId: 'old-' + task.id,
      pendingCreate: null, lastPushedDigest: '旧远端摘要', lastPushedInputDigest: '旧输入摘要',
    });
    return { task, group };
  });
  const firstBatch = tasks.slice(0, -1);
  const result = await batchSync(firstBatch.map(({ task }) => task.id));
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), { results: firstBatch.map(({ task }) => ({ taskId: task.id, status: 'success' })) });
  const saved = JSON.parse(store.getAllSettings().siyuanGroups) as Array<{ id: string; name: string }>;
  assert.deepEqual(saved.map((group) => group.name), openGroups.map((group) => group.name));
  assert.ok(saved.every((group) => group.id.startsWith('nb-recreated-')));

  const lateTask = tasks.at(-1)!.task;
  assert.equal(store.getSiyuanBinding(lateTask.id)?.notebookId, openGroups[0].id);
  assert.equal((await pushTask(lateTask.id)).statusCode, 200);
  assert.equal(calls.filter((call) => call.url === '/api/notebook/createNotebook').length, 2);
  assert.equal(createdDocs.length, tasks.length);
  for (const { task, group } of tasks) {
    const binding = store.getSiyuanBinding(task.id);
    const doc = createdDocs.find((item) => item.id === binding?.docId);
    assert.ok(doc);
    assert.equal(binding?.notebookId, saved.find((entry) => entry.name === group.name)?.id);
    assert.equal(doc.notebook, binding?.notebookId);
    assert.equal(binding?.pendingCreate, null);
    assert.equal(binding?.lastPushedInputDigest, siyuanTaskInputDigest(task));
  }
});

test('重建后的文档验真失败保留旧绑定和拉取快照，重试复用新预留文档', async () => {
  seedSavedSettings(openGroups);
  notebooks = [openNotebooks[1]];
  store.createRepo({ id: 'repo-1', name: '仓库', path: dataDir });
  const task = store.createTask({ repoId: 'repo-1', title: '迁移中的任务', requirement: '新正文' });
  const oldBinding = store.bindSiyuanTask(task.id, {
    baseUrl: remoteUrl, notebookId: openGroups[0].id, docId: 'old-doc',
    lastPushedDigest: '旧远端摘要', lastPushedInputDigest: '旧输入摘要', pendingCreate: null,
  });
  const snapshot = store.saveSiyuanSnapshot(task.id, oldBinding, {
    docId: 'old-doc', path: '/' + task.id + '-迁移中的任务', markdown: '上次拉取的原文',
  });
  assert.ok(snapshot);
  failedCreate = '异文';
  const failed = await pushTask(task.id);
  assert.equal(failed.statusCode, 409, failed.body);
  const { pendingReplacement, ...retained } = store.getSiyuanBinding(task.id)!;
  assert.deepEqual(retained, oldBinding);
  assert.deepEqual(store.getSiyuanSnapshot(task.id), snapshot);
  assert.equal(pendingReplacement?.docId, createdDocs[0].id);
  assert.equal(pendingReplacement?.notebookId, createdDocs[0].notebook);
  assert.equal(createdDocs[0].markdown, '创建后的其他正文');

  const recovered = await pushTask(task.id, { force: true });
  assert.equal(recovered.statusCode, 200, recovered.body);
  const binding = store.getSiyuanBinding(task.id)!;
  assert.equal(binding.docId, pendingReplacement?.docId);
  assert.equal(binding.notebookId, pendingReplacement?.notebookId);
  assert.equal(binding.pendingReplacement, undefined);
  assert.equal(store.getSiyuanSnapshot(task.id), null);
  assert.equal(calls.filter((call) => call.url === '/api/filetree/createDocByParent').length, 1);
});

test('创建时的并发占用与已有目标归属在单推和批量响应中分别标记', async () => {
  seedSavedSettings();
  store.createRepo({ id: 'repo-1', name: '仓库', path: dataDir });
  const task = store.createTask({ repoId: 'repo-1', title: '并发占位任务', requirement: '推送内容' });
  failedCreate = '并发占用';
  const single = await pushTask(task.id);
  assert.equal(single.statusCode, 409);
  assert.equal(single.json().conflict, true);
  assert.equal(single.json().conflictType, 'concurrent');
  const existing = await batchSync([task.id], 'push', true);
  assert.equal(existing.json().results[0].conflictType, 'targetOwnership');
  assert.equal(createdDocs[0].markdown, '并发文档正文');

  const other = store.createTask({ repoId: 'repo-1', title: '批量并发占位', requirement: '推送内容' });
  const concurrent = await batchSync([other.id]);
  assert.equal(concurrent.json().results[0].conflict, true);
  assert.equal(concurrent.json().results[0].conflictType, 'concurrent');
});
