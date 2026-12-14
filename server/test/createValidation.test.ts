import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import type { WorkerProfile } from '../src/types.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hub-create-validation-'));
const originalDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = root;
const { db, store } = await import('../src/db.js');
const { hasActiveExecution, hubEvents } = await import('../src/orchestrator.js');
const { registerApplication } = await import('../src/application.js');

const app = Fastify();
const events: Array<{ type: string; payload: unknown; ts: string }> = [];
const captureEvent = (event: (typeof events)[number]) => events.push(event);
const repo = { id: '验证仓库', name: '测试仓库', path: root };
const task = { repoId: repo.id, title: ' 测试任务 ', requirement: '' };
const worker = {
  id: '验证工人', name: '测试工人', engine: 'codex', permission: 'read-only', maxConcurrency: 1,
  commandPath: process.execPath, model: '',
} satisfies Partial<WorkerProfile>;
const notebook = { id: '测试笔记本', name: '测试分组' };
const notebookUrl = 'http://127.0.0.1:6806';
const plainFile = path.join(root, '普通文件.txt');

before(async () => {
  writeFileSync(plainFile, '这是普通文件', 'utf8');
  store.createRepo(repo);
  store.setSettings({ siyuanUrl: notebookUrl, siyuanGroups: JSON.stringify([notebook]) });
  for (const registered of store.listWorkers()) {
    store.updateWorkerStatus(registered.id, 'DISABLED', null);
  }
  const subtasks = [{ title: '模拟子任务', wave: 1, workerId: 'agy-coder', ownedPaths: ['server/src'], prompt: '模拟说明' }];
  const output = ['模拟规划方案', '```json', JSON.stringify({ subtasks }), '```'].join('\n');
  const fakePlanner = path.join(root, 'fakePlanner.cjs');
  const frame = JSON.stringify({ result: output });
  writeFileSync(fakePlanner, `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    assert.equal(fs.readFileSync('普通文件.txt', 'utf8'), '这是普通文件');
    assert.equal(fs.existsSync('agent-hub.db'), false);
    fs.writeFileSync('普通文件.txt', '模拟规划器意外写入');
    fs.writeFileSync(require('node:path').join(__dirname, '规划现场.txt'), process.cwd());
    process.stdin.resume();
    process.stdin.on('end', () => console.log(${JSON.stringify(frame)}));
  `, 'utf8');
  for (const id of ['agy-coder', 'mock-planner']) {
    store.upsertWorker({ ...worker, id, engine: 'custom', permission: id === 'agy-coder' ? 'workspace-write' : 'read-only',
      commandPath: process.execPath, extraArgs: [fakePlanner],
      envVars: {}, systemPrompt: '', status: 'AVAILABLE' });
  }
  hubEvents.on('event', captureEvent);
  await app.register(registerApplication, { port: 0 });
});

after(async () => {
  hubEvents.off('event', captureEvent);
  await app.close();
  db.close();
  if (originalDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = originalDataDir;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function post(url: string, payload?: unknown) {
  return app.inject({
    method: 'POST', url,
    headers: { host: 'localhost', ...(payload !== undefined && { 'content-type': 'application/json' }) },
    payload: JSON.stringify(payload),
  });
}

async function assertRejected(url: string, field: string, payload?: unknown, raw?: string) {
  const changes = db.prepare('SELECT total_changes() AS count');
  const before = changes.get();
  const eventCount = events.length;
  const response = raw === undefined ? await post(url, payload) : await app.inject({
    method: 'POST', url, headers: { host: 'localhost', 'content-type': 'application/json' }, payload: raw,
  });
  const detail = `${url} ${field} ${response.body}`;
  assert.equal(response.statusCode, 400, detail);
  const { error } = response.json();
  assert.ok(error.includes(field), detail);
  assert.match(error, /\p{Script=Han}/u, detail);
  assert.deepEqual(changes.get(), before, detail);
  assert.equal(events.length, eventCount, detail);
}

test('三个创建接口均拒绝空体、非对象和无效 JSON，且无写库或通知', async () => {
  for (const url of ['/api/tasks', '/api/repos', '/api/workers']) {
    for (const payload of [undefined, null, [], '字符串', 42, false]) {
      await assertRejected(url, 'body', payload);
    }
    await assertRejected(url, 'body', undefined, '');
    await assertRejected(url, 'body', undefined, '{');
  }
});

test('任务字段非法时不建单、不绑定思源分组、不启动规划', async () => {
  for (const [field, values] of [
    ['repoId', [undefined, 7, ' ', '未知仓库']],
    ['title', [undefined, 7, ' \t']],
    ['requirement', [undefined, null, {}]],
    ['architectDriver', [null, 7, '', '  ', '未知工人']],
    ['deferPlanning', [null, 0, 'false']],
    ['siyuanNotebookId', [7, ' ', '未配置笔记本']],
  ] as const) {
    for (const value of values) {
      await assertRejected('/api/tasks', field, { ...task, [field]: value });
    }
  }
});

test('仓库字段、目录和 Git 字面分支名非法时不建库', async () => {
  for (const [field, values] of [
    ['name', [undefined, 7, ' ']],
    ['path', [undefined, null, ' ', plainFile, path.join(root, '不存在'), '非法\0路径']],
    ['defaultBranch', [null, 7, ' ', 'HEAD', '-main', 'feature//new', 'feature/../main', 'refs/heads/main.lock', '@{-1}', 'main\0']],
    ['verifyCommand', [false]],
  ] as const) {
    for (const value of values) {
      await assertRejected('/api/repos', field, { ...repo, [field]: value });
    }
  }
});

test('仓库省略或留空分支时保存 main，也可保存尚未创建的合法分支', async () => {
  for (const [index, defaultBranch] of [undefined, '', 'feature/中文分支'].entries()) {
    const repoPath = path.join(root, `repo-case-${index}`);
    mkdirSync(repoPath);
    const input = {
      id: index === 0 ? undefined : `repo-case-${index}`, name: repo.name, path: repoPath, defaultBranch,
      verifyCommand: index === 2 ? 'npm test' : undefined,
    };
    const response = await post('/api/repos', input);
    assert.equal(response.statusCode, 200, response.body);
    const saved = response.json();
    if (input.id === undefined) assert.match(saved.id, /^repo-[a-z0-9-]+$/i);
    else assert.equal(saved.id, input.id);
    assert.deepEqual(store.getRepo(saved.id), {
      id: saved.id, name: input.name, path: input.path, defaultBranch: defaultBranch || 'main',
      verifyCommand: input.verifyCommand ?? '', createdAt: saved.createdAt,
    });
  }
});

test('工人字段非法时拒绝更新且不发送工人更新通知', async () => {
  store.upsertWorker({ ...worker, extraArgs: [], envVars: {}, systemPrompt: '' });
  for (const [field, values] of [
    ['id', [undefined, 7, ' ']],
    ['name', [undefined, false, ' ']],
    ['engine', [undefined, 'other']],
    ['permission', [undefined, 'full-access']],
    ['maxConcurrency', [undefined, '1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]],
    ['commandPath', [null, 42]],
    ['model', [7, '模型\n名称']],
    ['reasoningEffort', ['invalid', null]],
    ['extraArgs', ['--debug', [7]]],
    ['envVars', [null, [], 'A=1', { A: 1 }, { A: true }]],
    ['systemPrompt', [{}]],
    ['status', ['BUSY', null]],
  ] as const) {
    for (const value of values) {
      await assertRejected('/api/workers', field, { ...worker, [field]: value });
    }
  }
  for (const engine of ['custom', 'kimi', 'codex']) {
    for (const commandPath of [undefined, '', ' \t']) {
      await assertRejected('/api/workers', 'commandPath', { ...worker, engine, commandPath });
    }
  }
});

test('新数据库不预置 Codex 或 Kimi，显式配置后保存并拒绝清空路径', async () => {
  assert.equal(store.getWorker('codex-reviewer'), null);
  for (const [id, engine] of [['codex-main', 'codex'], ['kimi-coder', 'kimi']]) {
    assert.equal(store.getWorker(id), null);
    const input = { ...worker, id, engine, commandPath: path.join(root, 'CLI 工具', engine) };
    const response = await post('/api/workers', input);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(store.getWorker(id)?.commandPath, input.commandPath);
    await assertRejected('/api/workers', 'commandPath', { ...input, commandPath: '' });
    assert.equal(store.getWorker(id)?.commandPath, input.commandPath);
  }
});

test('工人创建沿用缺省值，更新保留缺省状态与推理强度并发送通知', async () => {
  const input = { ...worker, id: '工人更新测试', model: undefined };
  const initial = await post('/api/workers', input);
  assert.equal(initial.statusCode, 200, initial.body);
  assert.deepEqual(store.getWorker(input.id), {
    ...input, model: '', reasoningEffort: '', status: 'AVAILABLE', lastError: null,
    extraArgs: [], envVars: {}, systemPrompt: '', createdAt: initial.json().createdAt,
  });

  const config = {
    ...input, engine: 'custom', commandPath: process.execPath, model: ' 测试模型 ', reasoningEffort: 'high',
    permission: 'workspace-write', maxConcurrency: 4, extraArgs: ['--flag'], envVars: { EMPTY: '', VALUE: '文本' },
    systemPrompt: '测试提示', status: 'DISABLED',
  } satisfies Partial<WorkerProfile>;
  const configured = await post('/api/workers', config);
  assert.equal(configured.statusCode, 200, configured.body);
  assert.equal(store.getWorker(input.id)?.status, 'DISABLED');
  store.updateWorkerStatus(input.id, 'AUTH_EXPIRED', '测试错误');
  const updated = await post('/api/workers', {
    ...config, name: '修改名称', status: undefined, reasoningEffort: undefined,
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(store.getWorker(input.id), {
    ...config, name: '修改名称', model: '测试模型', status: 'AUTH_EXPIRED', lastError: '测试错误',
    createdAt: initial.json().createdAt,
  });
  assert.deepEqual(updated.json(), store.getWorker(input.id));
  assert.equal(events.at(-1)?.type, 'workers_updated');
  assert.deepEqual(events.at(-1)?.payload, store.listWorkers());
});

test('手动任务保留空需求和思源绑定', async () => {
  const response = await post('/api/tasks', { ...task, architectDriver: 'manual', siyuanNotebookId: notebook.id });
  assert.equal(response.statusCode, 200, response.body);
  const saved = response.json();
  assert.deepEqual(store.getTask(saved.id), saved);
  assert.equal(saved.repoId, task.repoId);
  assert.equal(saved.title, task.title);
  assert.equal(saved.requirement, '');
  assert.equal(saved.architectDriver, 'manual');
  assert.equal(saved.status, 'NEW');
  assert.equal(store.getSiyuanBinding(saved.id)?.notebookId, notebook.id);
  assert.equal(store.getSiyuanBinding(saved.id)?.baseUrl, notebookUrl);
  assert.equal(hasActiveExecution(saved.id), false);
});

async function waitForProposal(id: string) {
  const deadline = Date.now() + 5000;
  while (hasActiveExecution(id) && Date.now() < deadline) await delay(10);
  assert.equal(hasActiveExecution(id), false, '模拟规划应结束');
  const logs = store.listLogs(id);
  const saved = store.getTask(id)!;
  assert.equal(saved.status, 'PENDING_APPROVAL', logs.map(({ message }) => message).join('\n'));
  return saved;
}

test('带附件建单只延后首次规划，打回后由原工人重新规划', async () => {
  const architectDriver = 'mock-planner';
  const created = await post('/api/tasks', { ...task, architectDriver, deferPlanning: true });
  assert.equal(created.statusCode, 200);
  const { id, status } = created.json();
  assert.equal(status, 'NEW');
  assert.equal(hasActiveExecution(id), false);
  assert.equal(store.getTask(id)?.architectDriver, architectDriver);
  assert.equal((await post(`/api/tasks/${id}/plan`, { workerId: architectDriver })).statusCode, 200);
  const first = await waitForProposal(id);
  const copied = readFileSync(path.join(root, '规划现场.txt'), 'utf8');
  assert.notEqual(copied, root);
  assert.equal(existsSync(copied), false);
  assert.equal(readFileSync(plainFile, 'utf8'), '这是普通文件');
  const rejected = await post(`/api/tasks/${id}/reject`, { proposalVersion: first.proposalVersion, comment: '补充验收' });
  assert.equal(rejected.statusCode, 200, rejected.body);
  const next = await waitForProposal(id);
  assert.equal(next.proposalVersion, first.proposalVersion + 1);
  assert.equal(next.architectDriver, architectDriver);
  assert.equal(store.listLogs(id).filter((row) => row.workerId === architectDriver && row.message.includes('已调用')).length, 2);
});

test('缺省、显式 antigravity 与注册工人均可启动模拟自动规划', async () => {
  for (const architectDriver of [undefined, 'antigravity', 'mock-planner']) {
    const response = await post('/api/tasks', { ...task, architectDriver });
    assert.equal(response.statusCode, 200, response.body);
    const saved = response.json();
    assert.equal(saved.architectDriver, architectDriver ?? 'antigravity');
    assert.equal(saved.status, 'PLANNING');
    await waitForProposal(saved.id);
    const logs = store.listLogs(saved.id);
    assert.ok(logs.some(({ workerId }) => workerId === (architectDriver === 'mock-planner' ? 'mock-planner' : 'agy-coder')));
    assert.match(store.getTask(saved.id)?.proposalMarkdown ?? '', /^模拟规划方案/);
    assert.equal(store.listSubtasks(saved.id)[0]?.title, '模拟子任务');
  }
});
