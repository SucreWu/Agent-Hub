import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';

const root = mkdtempSync(path.join(os.tmpdir(), 'hub-idem-'));
const originalData = process.env.AGENT_HUB_DATA_DIR;
const originalTrees = process.env.AGENT_HUB_WORKTREES_DIR;
process.env.AGENT_HUB_DATA_DIR = root;
process.env.AGENT_HUB_WORKTREES_DIR = path.join(root, 'trees');

const { db, store } = await import('../src/db.js');
store.upsertWorker(codexTestWorker());
const { registerApplication } = await import('../src/application.js');
const { registerIdempotencyGuard } = await import('../src/idempotency.js');

let app: FastifyInstance;
let repoId: string;

before(async () => {
  const repoDir = path.join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  repoId = store.createRepo({
    name: 'idem-repo',
    path: repoDir,
    defaultBranch: 'main',
    verifyCommand: '',
  }).id;
  app = Fastify({ logger: false });
  await app.register(registerApplication, { port: 0 });
  await app.ready();
});

after(async () => {
  await app.close();
  db.close();
  if (originalData === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = originalData;
  if (originalTrees === undefined) delete process.env.AGENT_HUB_WORKTREES_DIR;
  else process.env.AGENT_HUB_WORKTREES_DIR = originalTrees;
  rmSync(root, { recursive: true, force: true });
});

function createPendingTask(title: string) {
  const task = store.createTask({ repoId, title, requirement: '测试需求', architectDriver: 'manual' });
  store.publishProposal(task.id, {
    expectedVersion: task.proposalVersion,
    expectedStatus: task.status,
    proposalMarkdown: '测试方案正文',
    subtasks: [{
      title: '子任务 1',
      wave: 1,
      workerId: 'codex-main',
      ownedPaths: ['server/src'],
      prompt: '实现改动',
    }],
  });
  return store.getTask(task.id)!;
}

test('相同 Idempotency-Key 重复打回方案只生效一次并回放响应', async () => {
  const task = createPendingTask('打回幂等测试');
  const payload = { proposalVersion: task.proposalVersion, comment: '前后端拆分一下子任务' };
  const headers = { 'idempotency-key': 'reject-key-001' };

  const first = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/reject`, headers, payload });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['idempotency-replayed'], undefined);
  assert.equal(first.json().status, 'PLANNING');

  const second = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/reject`, headers, payload });
  assert.equal(second.statusCode, 200);
  assert.equal(second.headers['idempotency-replayed'], 'true');
  assert.deepEqual(second.json(), first.json());

  const rejectLogs = store.listLogs(task.id, 100).filter((entry) => entry.message.includes('方案被打回'));
  assert.equal(rejectLogs.length, 1);
});

test('不同 Idempotency-Key 重复打回同一版本返回 409 且不重复写日志', async () => {
  const task = createPendingTask('打回防重测试');
  const payload = { proposalVersion: task.proposalVersion, comment: '拆分子任务' };

  const first = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/reject`,
    headers: { 'idempotency-key': 'reject-key-a' },
    payload,
  });
  assert.equal(first.statusCode, 200);

  const second = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/reject`,
    headers: { 'idempotency-key': 'reject-key-b' },
    payload,
  });
  assert.equal(second.statusCode, 409);

  const rejectLogs = store.listLogs(task.id, 100).filter((entry) => entry.message.includes('方案被打回'));
  assert.equal(rejectLogs.length, 1);
});

test('相同 Idempotency-Key 重复新建任务只建一单，复用 key 改内容返回 409', async () => {
  const payload = { repoId, title: '幂等建单测试', requirement: '验证防重建单', architectDriver: 'manual' };
  const headers = { 'idempotency-key': 'create-task-001' };

  const first = await app.inject({ method: 'POST', url: '/api/tasks', headers, payload });
  assert.equal(first.statusCode, 200);
  const createdId = first.json().id;

  const second = await app.inject({ method: 'POST', url: '/api/tasks', headers, payload });
  assert.equal(second.statusCode, 200);
  assert.equal(second.headers['idempotency-replayed'], 'true');
  assert.equal(second.json().id, createdId);

  const conflict = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    headers,
    payload: { ...payload, title: '篡改标题' },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'IDEMPOTENCY_KEY_REUSED');

  const invalid = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    headers: { 'idempotency-key': 'bad key with spaces' },
    payload,
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, 'INVALID_IDEMPOTENCY_KEY');
});

test('并发重入相同 Idempotency-Key 返回 409 且仅执行一次业务逻辑', async () => {
  const localApp = Fastify({ logger: false });
  registerIdempotencyGuard(localApp);

  let executions = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });

  localApp.post('/api/slow-action', async () => {
    executions += 1;
    await gate;
    return { ok: true, executions };
  });
  await localApp.ready();

  try {
    const firstPromise = localApp.inject({
      method: 'POST',
      url: '/api/slow-action',
      headers: { 'idempotency-key': 'concurrent-001' },
      payload: { step: 1 },
    });

    // 等第一个请求进入路由处理器后再并发发第二个相同 key 请求
    await new Promise((resolve) => setTimeout(resolve, 15));
    const concurrent = await localApp.inject({
      method: 'POST',
      url: '/api/slow-action',
      headers: { 'idempotency-key': 'concurrent-001' },
      payload: { step: 1 },
    });
    assert.equal(concurrent.statusCode, 409);
    assert.equal(concurrent.json().code, 'IDEMPOTENCY_IN_PROGRESS');

    release();
    const first = await firstPromise;
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json(), { ok: true, executions: 1 });
    assert.equal(executions, 1);

    const replay = await localApp.inject({
      method: 'POST',
      url: '/api/slow-action',
      headers: { 'idempotency-key': 'concurrent-001' },
      payload: { step: 1 },
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.headers['idempotency-replayed'], 'true');
    assert.deepEqual(replay.json(), { ok: true, executions: 1 });
  } finally {
    await localApp.close();
  }
});

test('POST /api/tasks/:id/plan 对执行中或不存在的任务同步返回 409/404 防止重复触发', async () => {
  const missing = await app.inject({
    method: 'POST',
    url: '/api/tasks/T-999/plan',
    headers: { 'idempotency-key': 'plan-missing-1' },
    payload: { workerId: 'codex-main' },
  });
  assert.equal(missing.statusCode, 404);

  const task = createPendingTask('执行中禁止重复规划');
  store.approveProposal(task.id, task.proposalVersion, '');

  const running = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/plan`,
    headers: { 'idempotency-key': 'plan-running-1' },
    payload: { workerId: 'codex-main' },
  });
  assert.equal(running.statusCode, 409);
});

test('打回方案后自动按 architectDriver 触发重新规划并携带打回意见产出新版本', async () => {
  const promptDump = path.join(root, 'replan-prompt.txt');
  const fakePlannerScript = path.join(root, 'fake-planner.cjs');
  writeFileSync(fakePlannerScript, [
    "const fs = require('node:fs');",
    "const prompt = fs.readFileSync(0, 'utf8');",
    `fs.writeFileSync(${JSON.stringify(promptDump)}, prompt, 'utf8');`,
    "const markdown = '# v2 拆分方案\\n\\n```json\\n' + JSON.stringify({",
    "  subtasks: [",
    "    { title: '后端接口', wave: 1, workerId: 'codex-main', ownedPaths: ['server/src'], prompt: '实现后端' },",
    "    { title: '前端页面', wave: 2, workerId: 'codex-main', ownedPaths: ['web/src'], prompt: '实现前端' },",
    "  ],",
    "}) + '\\n```';",
    "process.stdout.write(JSON.stringify({ result: markdown }) + '\\n');",
  ].join('\n'), 'utf8');

  const plannerId = 'fake-auto-planner';
  store.upsertWorker({
    ...store.getWorker('codex-main')!,
    id: plannerId,
    name: '模拟自动规划器',
    engine: 'custom',
    commandPath: process.execPath,
    extraArgs: [fakePlannerScript],
    status: 'AVAILABLE',
  });

  const created = store.createTask({
    repoId,
    title: '打回自动重规划测试',
    requirement: '需要支持多仓库设置',
    architectDriver: plannerId,
  });
  store.publishProposal(created.id, {
    expectedVersion: created.proposalVersion,
    expectedStatus: created.status,
    proposalMarkdown: '# v1 初始方案',
    subtasks: [{
      title: '单子任务',
      wave: 1,
      workerId: 'codex-main',
      ownedPaths: ['server/src', 'web/src'],
      prompt: '一起改',
    }],
  });
  const pending = store.getTask(created.id)!;

  const rejected = await app.inject({
    method: 'POST',
    url: `/api/tasks/${pending.id}/reject`,
    headers: { 'idempotency-key': 'reject-auto-replan-1' },
    payload: { proposalVersion: pending.proposalVersion, comment: '前后端拆分一下子任务' },
  });
  assert.equal(rejected.statusCode, 200);
  assert.equal(rejected.json().status, 'PLANNING');

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const latest = store.getTask(pending.id)!;
    if (latest.status === 'PENDING_APPROVAL' && latest.proposalVersion === pending.proposalVersion + 1) break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }

  const replanned = store.getTask(pending.id)!;
  assert.equal(replanned.status, 'PENDING_APPROVAL');
  assert.equal(replanned.proposalVersion, pending.proposalVersion + 1);
  assert.equal(store.listSubtasks(pending.id).length, 2);
  assert.match(readFileSync(promptDump, 'utf8'), /前后端拆分一下子任务/);
});

test('默认规划工人不可用时，打回方案会记录明确的手动规划提示日志', async () => {
  const disabledPlannerId = 'disabled-planner';
  store.upsertWorker({
    ...store.getWorker('codex-main')!,
    id: disabledPlannerId,
    name: '已停用规划器',
    status: 'DISABLED',
  });
  const created = store.createTask({
    repoId,
    title: '规划工人不可用提示测试',
    requirement: '测试提示',
    architectDriver: disabledPlannerId,
  });
  store.publishProposal(created.id, {
    expectedVersion: created.proposalVersion,
    expectedStatus: created.status,
    proposalMarkdown: '# v1 方案',
    subtasks: [{
      title: '子任务',
      wave: 1,
      workerId: 'codex-main',
      ownedPaths: ['server/src'],
      prompt: '改动',
    }],
  });
  const pending = store.getTask(created.id)!;

  const rejected = await app.inject({
    method: 'POST',
    url: `/api/tasks/${pending.id}/reject`,
    payload: { proposalVersion: pending.proposalVersion, comment: '调整方案' },
  });
  assert.equal(rejected.statusCode, 200);
  const logs = store.listLogs(pending.id, 50).map((entry) => entry.message);
  assert.ok(logs.some((msg) => msg.includes(`默认规划工人 (${disabledPlannerId}) 当前不可用`)));
});
