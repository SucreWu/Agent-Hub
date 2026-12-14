import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test, type TestContext } from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import type { ProposalSubtaskInput, SubtaskRecord, TaskRecord, WorkerProfile } from '../src/types.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hub-slots-'));
const savedData = process.env.AGENT_HUB_DATA_DIR;
const savedTrees = process.env.AGENT_HUB_WORKTREES_DIR;
process.env.AGENT_HUB_DATA_DIR = root;
process.env.AGENT_HUB_WORKTREES_DIR = path.join(root, 'trees');
const { db, store } = await import('../src/db.js');
const {
  ChatRequestError, chatWithSupervisor, dispatchSupervisorAction, hasActiveExecution, hasActiveSupervisorChat, hubEvents,
  resumeApprovedTask, runApprovedTask,
} = await import('../src/orchestrator.js');
const { registerApplication } = await import('../src/application.js');
const { actionCard, captureActionScope, offerAction, queueAction, activeActionReceipts, recoverSupervisorActions } =
  await import('../src/supervisorActions.js');
const app = Fastify();

before(async () => {
  await app.register(registerApplication, { port: 0 });
});

after(async () => {
  await nextTurn();
  await app.close();
  db.close();
  if (savedData === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = savedData;
  if (savedTrees === undefined) delete process.env.AGENT_HUB_WORKTREES_DIR;
  else process.env.AGENT_HUB_WORKTREES_DIR = savedTrees;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// Node 在真实工作树中执行假 Codex。每次启动获得独立的屏障，事件编号给出跨进程的实际先后顺序。
const fakeCodex = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const dir = process.env.HUB_BARRIER_DIR;
const prompt = fs.readFileSync(0, 'utf8');
const tag = prompt.match(/工单编号=([a-z0-9]+)/)?.[1];
if (!tag) throw new Error('缺少测试工单编号');
const db = new DatabaseSync(path.join(dir, 'events.db'));
db.exec('PRAGMA busy_timeout = 10000');
const event = db.prepare('INSERT INTO events(worker, tag, kind) VALUES (?, ?, ?)');
const record = kind => event.run(process.env.HUB_WORKER, tag, kind);
const start = record('start').lastInsertRowid;
const gate = path.join(dir, 'gate-' + start);
const wait = new Int32Array(new SharedArrayBuffer(4));
const deadline = Date.now() + 180000;
while (!fs.existsSync(gate) && !fs.existsSync(path.join(dir, '放行全部'))) {
  if (Date.now() >= deadline) throw new Error('等待工人放行超时');
  Atomics.wait(wait, 0, 0, 15);
}
const result = fs.existsSync(gate) ? fs.readFileSync(gate, 'utf8') : '成功';
const failed = result !== '成功';
if (result === '鉴权过期') console.error('401：CLI 登录已过期');
if (!failed && /^任务:/m.test(prompt)) fs.writeFileSync(tag + '.txt', '已完成 ' + tag, 'utf8');
console.log(JSON.stringify({ type: 'thread.started', thread_id: '会话-' + tag }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '工人回复' } }));
record('exit');
db.close();
process.exitCode = failed ? 1 : 0;
`;

async function until(check: () => boolean, reason: string, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('等待超时：' + reason);
    await delay(20);
  }
}

function item(workerId: string, tag: string, wave = 1): ProposalSubtaskInput {
  return { workerId, title: tag, prompt: '工单编号=' + tag, ownedPaths: [tag + '.txt'], wave, maxRetries: 0 };
}

type WorkerEvent = { id: number; worker: string; tag: string; kind: 'start' | 'exit' };
function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(root, 'case-'));
  const events = new DatabaseSync(path.join(dir, 'events.db'));
  events.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000');
  events.exec('CREATE TABLE events(id INTEGER PRIMARY KEY, worker TEXT, tag TEXT, kind TEXT)');
  const tasks: string[] = [];
  t.after(async () => {
    writeFileSync(path.join(dir, '放行全部'), '');
    await until(() => tasks.every((id) => !hasActiveExecution(id) && !hasActiveSupervisorChat(id)), '测试任务收尾');
    events.close();
  });

  function worker(name: string, maxConcurrency = 1) {
    const id = path.basename(dir) + '-' + name;
    store.upsertWorker({
      ...codexTestWorker(id), maxConcurrency, envVars: { HUB_WORKER: id, HUB_BARRIER_DIR: dir },
    });
    return id;
  }

  function task(subtasks: ProposalSubtaskInput[], legacy = false) {
    const repo = mkdtempSync(path.join(dir, 'repo-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'worker@example.invalid');
    git('config', 'user.name', '测试工人');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(path.join(repo, 'exec'), fakeCodex, 'utf8');
    git('add', 'exec');
    git('commit', '-m', '建立测试仓库');
    const repoId = store.createRepo({ name: path.basename(repo), path: repo, defaultBranch: 'main' }).id;
    const record = store.createTask({ repoId, title: '并发测试', requirement: '按波次交付', architectDriver: 'manual' });
    tasks.push(record.id);
    if (legacy) {
      store.replaceSubtasks(record.id, subtasks);
      return record;
    }
    const plan = store.publishProposal(record.id, {
      expectedStatus: record.status, expectedVersion: record.proposalVersion, proposalMarkdown: '并发测试', subtasks,
    });
    return store.approveProposal(record.id, plan.task.proposalVersion);
  }

  function history() {
    return events.prepare('SELECT * FROM events ORDER BY id').all() as WorkerEvent[];
  }

  async function started(tag: string, occurrence = 1, timeout?: number) {
    const starts = () => history().filter((event) => event.tag === tag && event.kind === 'start');
    await until(() => starts().length >= occurrence, tag + ' 第 ' + occurrence + ' 次启动', timeout);
    return starts()[occurrence - 1];
  }

  function release(start: WorkerEvent, result: '成功' | '失败' | '鉴权过期' = '成功') {
    writeFileSync(path.join(dir, 'gate-' + start.id), result, 'utf8');
  }

  function peak(workerId: string) {
    let active = 0;
    let max = 0;
    for (const event of history().filter((e) => e.worker === workerId)) {
      active += event.kind === 'start' ? 1 : -1;
      assert.ok(active >= 0);
      max = Math.max(max, active);
    }
    assert.equal(active, 0);
    return max;
  }
  return { worker, task, history, started, release, peak };
}

function subtask(task: TaskRecord, tag: string) {
  const record = store.listSubtasks(task.id).find((s) => s.title === tag);
  assert.ok(record, tag);
  return record;
}

function pending(task: TaskRecord, tag: string) {
  const s = subtask(task, tag);
  assert.equal(s.status, 'PENDING', tag);
  assert.deepEqual([s.worktreePath, s.branchName, s.baseSha, s.reviewedSha], [null, null, null, null]);
  assert.equal(store.getTask(task.id)!.status, 'RUNNING');
}

function status(task: TaskRecord, expected: TaskRecord['status']) {
  const record = store.getTask(task.id)!;
  assert.equal(record.status, expected, record.summaryReport);
}

function post(url: string, payload?: object) {
  return app.inject({ method: 'POST', url, headers: { host: 'localhost' }, payload });
}

function actionBinding(task: TaskRecord, site: SubtaskRecord) {
  return {
    actionId: 'manual-' + crypto.randomUUID(), proposalVersion: task.proposalVersion,
    executionRunId: task.executionRunId, executionId: site.executionId, revision: site.updatedAt,
  };
}

test('跨进程恢复仅重放有等待凭据的原转派，取消、现场过期和重复确认不能多派', async (t) => {
  const f = fixture(t);
  const original = f.worker('原工人');
  const worker = f.worker('接手工人');
  const jobs = ['resume', 'cancel', 'stale', 'rework'].map((tag) => {
    const task = f.task([item(tag === 'rework' ? worker : original, tag)]);
    const site = subtask(task, tag);
    if (tag !== 'cancel') store.updateTask(task.id, { status: 'PAUSED_ATTENTION' });
    const binding = actionBinding(task, site);
    const action = tag === 'rework'
      ? { type: 'rework_subtask', subtaskId: site.id, instruction: '保留原始返工', binding }
      : { type: 'reassign_subtask', subtaskId: site.id, targetWorkerId: worker, instruction: '保留原始交接', binding };
    return { tag, task, action, url: `/api/tasks/${task.id}/actions/${binding.actionId}/resume` };
  });
  // 临时进程占满名额后只完成入队，退出时丢失整个内存队列。
  const child = [
    "import { requestWorkerSlot } from './server/src/workerSlots.ts';",
    "import { dispatchSupervisorAction, pauseRunningTask } from './server/src/orchestrator.ts';",
    "const { worker, jobs } = JSON.parse(process.argv[1]);",
    "await requestWorkerSlot(worker, () => 1).ready;",
    "for (const { tag, task, action } of jobs) {",
    "  const result = await dispatchSupervisorAction(task.id, action, true);",
    "  if (result.status !== 'queued') throw new Error('测试指令没有排队');",
    "  if (tag === 'cancel') await pauseRunningTask(task.id);",
    "}",
  ].join('\n');
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child, JSON.stringify({ worker, jobs })],
    { cwd: path.resolve(import.meta.dirname, '../..'), windowsHide: true, stdio: 'pipe' });
  recoverSupervisorActions();
  assert.deepEqual(f.history(), []);
  for (const { tag, task, action, url } of jobs) {
    const [receipt] = activeActionReceipts(task);
    assert.equal(receipt.status, 'interrupted');
    assert.throws(() => resumeApprovedTask(task.id), /监工指令中断/);
    if (tag === 'cancel') {
      assert.equal(receipt.recovery, undefined);
      continue;
    }
    assert.equal(receipt.recovery?.workerId, worker);
    const body = { token: receipt.recovery!.token, instruction: '客户端不能改写指令' };
    assert.equal((await post(url, { token: '错误凭据' })).statusCode, 409);
    if (tag === 'stale') {
      store.updateSubtask(action.subtaskId, { prompt: '已由其他操作更新' });
      assert.equal((await post(url, body)).statusCode, 409);
      assert.equal(subtask(task, tag).workerId, original);
      assert.equal(activeActionReceipts(task)[0].recovery, undefined);
      continue;
    }
    const accepted = await post(url, body);
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(accepted.json().receipt.actionId, action.binding.actionId);
    assert.equal(accepted.json().receipt.status, 'applied');
    assert.deepEqual((await post(url, body)).json(), accepted.json());
    const started = await f.started(tag);
    assert.equal(started.worker, worker);
    const prompt = subtask(task, tag).prompt;
    assert.ok(prompt.endsWith(action.instruction));
    assert.doesNotMatch(prompt, /客户端不能改写/);
    f.release(started);
    await until(() => !hasActiveExecution(task.id), '已恢复指令运行结束');
    status(task, 'DONE');
  }
  assert.deepEqual(f.history().filter((entry) => entry.kind === 'start').map((entry) => entry.tag), ['resume', 'rework']);
});

test('监工卡片过期和重复提交均不能派发，重启中断后须明确重新下发', async (t) => {
  const f = fixture(t);
  const old = f.worker('原实例');
  const replacement = f.worker('接手实例');
  const task = f.task([item(old, 'resume')]);
  const site = subtask(task, 'resume');
  store.updateTask(task.id, { status: 'PAUSED_ATTENTION' });
  const url = `/api/tasks/${task.id}/actions`;
  const action = { type: 'reassign_subtask' as const, subtaskId: site.id, targetWorkerId: replacement };
  const message = store.appendMessage(task.id, { role: 'assistant', mode: 'diagnose', workerId: old, subtaskId: site.id,
    content: '建议转派\n```hub-action\n' + JSON.stringify(action) + '\n```' });
  offerAction(message, captureActionScope(task.id)!, action);
  const card = { ...action, ...actionCard(message) };
  assert.equal((await post(url, action)).statusCode, 409);
  for (const patch of [{ executionId: '旧现场' }, { executionRunId: '旧轮次' }, { proposalVersion: 0 }]) {
    assert.equal((await post(url, { ...card, binding: { ...card.binding, ...patch } })).statusCode, 409);
  }
  queueAction(task.id, action, card.binding!, true);
  assert.equal((await post(url, card)).json().receipt.status, 'queued');
  recoverSupervisorActions();
  assert.equal(actionCard(message)?.receipt.status, 'interrupted');
  assert.throws(() => resumeApprovedTask(task.id), /监工指令中断/);
  assert.equal((await post(url, card)).statusCode, 409);
  assert.equal(subtask(task, 'resume').workerId, old);
  assert.equal(f.history().length, 0);

  const renewed = { ...action, binding: actionBinding(task, site) };
  const accepted = await post(url, renewed);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().receipt.status, 'applied');
  assert.equal(actionCard(message)?.receipt.status, 'superseded');
  assert.ok(activeActionReceipts(task).every((entry) => entry.status !== 'interrupted'));
  const started = await f.started('resume');
  assert.equal(started.worker, replacement);
  assert.deepEqual((await post(url, renewed)).json(), accepted.json());
  assert.equal(f.history().length, 1);
  f.release(started);
});

async function updateWorker(workerId: string, patch: Partial<Pick<WorkerProfile, 'status' | 'maxConcurrency'>>) {
  const response = await post('/api/workers', { ...store.getWorker(workerId), ...patch });
  assert.equal(response.statusCode, 200, response.body);
  for (const [key, value] of Object.entries(patch)) assert.equal(response.json()[key], value);
}

async function resetWorker(workerId: string) {
  const response = await post(`/api/workers/${encodeURIComponent(workerId)}/reset`);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(store.getWorker(workerId)?.status, 'AVAILABLE');
  assert.equal(store.getWorker(workerId)?.lastError, null);
}

test('限额一跨父任务和波次先进先出，同波预留阻止重复领取且其他工人并行', async (t) => {
  const f = fixture(t);
  const shared = f.worker('共享');
  const left = f.worker('左');
  const right = f.worker('右');
  const a = f.task([item(shared, 'a1'), item(shared, 'a2'), item(left, 'peer'), item(shared, 'a3', 2)]);
  const b = f.task([item(right, 'b1'), item(shared, 'b2', 2), item(right, 'witness', 2)]);
  const runB = runApprovedTask(b);
  const b1 = await f.started('b1');
  const runA = runApprovedTask(a);
  const [a1, peer] = await Promise.all([f.started('a1'), f.started('peer')]);
  f.release(b1);
  const witness = await f.started('witness');
  pending(a, 'a2');
  pending(a, 'a3');
  pending(b, 'b2');
  assert.deepEqual(f.history().filter((e) => e.worker === shared).map((e) => e.tag), ['a1']);
  await assert.rejects(dispatchSupervisorAction(a.id, {
    type: 'rework_subtask', subtaskId: subtask(a, 'a2').id, instruction: '再次领取',
  }), { statusCode: 409 });
  await assert.rejects(dispatchSupervisorAction(a.id, {
    type: 'reassign_subtask', subtaskId: subtask(a, 'a3').id, targetWorkerId: right,
  }), { statusCode: 409 });
  await runApprovedTask(a);
  f.release(peer);
  f.release(witness);
  f.release(a1);
  const a2 = await f.started('a2');
  pending(a, 'a3');
  pending(b, 'b2');
  f.release(a2);
  f.release(await f.started('b2'));
  const a3 = await f.started('a3');
  for (const tag of ['a1', 'a2', 'peer']) {
    assert.equal(subtask(a, tag).status, 'DONE');
    assert.ok(subtask(a, tag).reviewedSha);
  }
  f.release(a3);
  await Promise.all([runA, runB]);
  assert.deepEqual(f.history().filter((e) => e.worker === shared).map((e) => [e.kind, e.tag]),
    ['a1', 'a2', 'b2', 'a3'].flatMap((tag) => [['start', tag], ['exit', tag]]));
  assert.equal(f.peak(shared), 1);
  status(a, 'DONE');
  status(b, 'DONE');
});

test('限额二占满后按空出的名额补位，最后一个同波工人退出后再启动下一波', async (t) => {
  const f = fixture(t);
  const w = f.worker('双名额', 2);
  const task = f.task([item(w, 'first'), item(w, 'second'), item(w, 'third'), item(w, 'fourth'), item(w, 'last', 2)]);
  const run = runApprovedTask(task);
  const [first, second] = await Promise.all([f.started('first'), f.started('second')]);
  pending(task, 'third');
  pending(task, 'fourth');
  f.release(second);
  const third = await f.started('third');
  pending(task, 'fourth');
  f.release(first);
  const fourth = await f.started('fourth');
  f.release(fourth);
  await until(() => subtask(task, 'fourth').status === 'DONE', '同波第四项完成');
  pending(task, 'last');
  f.release(third);
  f.release(await f.started('last'));
  await run;
  assert.equal(f.peak(w), 2);
  assert.deepEqual(f.history().filter((e) => e.kind === 'exit').map((e) => e.tag),
    ['second', 'first', 'fourth', 'third', 'last']);
  status(task, 'DONE');
});

test('转派和恢复与普通派发争用同一工人，工人异常退出后队首继续执行', async (t) => {
  const f = fixture(t);
  const shared = f.worker('共享');
  const previous = f.worker('原工人');
  const repair = f.task([item(previous, 'repair')]);
  const initial = runApprovedTask(repair);
  f.release(await f.started('repair'), '失败');
  await initial;
  status(repair, 'PAUSED_ATTENTION');
  const oldSite = subtask(repair, 'repair');
  const normal = f.task([item(shared, 'holder'), item(shared, 'queued')]);
  const running = runApprovedTask(normal);
  const holder = await f.started('holder');
  const handoff = dispatchSupervisorAction(repair.id, {
    type: 'reassign_subtask', subtaskId: oldSite.id, targetWorkerId: shared, instruction: '接手现场',
  });
  assert.ok(hasActiveExecution(repair.id));
  pending(normal, 'queued');
  await assert.rejects(dispatchSupervisorAction(repair.id, {
    type: 'rework_subtask', subtaskId: oldSite.id, instruction: '重复领取',
  }), { statusCode: 409 });

  f.release(holder, '失败');
  const queued = await f.started('queued');
  assert.equal(subtask(normal, 'holder').status, 'FAILED');
  f.release(queued);
  const transferred = await f.started('repair', 2);
  assert.equal(transferred.worker, shared);
  assert.equal(subtask(repair, 'repair').worktreePath, oldSite.worktreePath);
  await running;
  status(normal, 'PAUSED_ATTENTION');
  resumeApprovedTask(normal.id);
  assert.ok(hasActiveExecution(normal.id));
  f.release(transferred);
  f.release(await f.started('holder', 2));
  await handoff;
  await until(() => !hasActiveExecution(normal.id) && !hasActiveExecution(repair.id), '恢复及转派完成');
  status(normal, 'DONE');
  status(repair, 'DONE');
  assert.deepEqual(f.history().filter((e) => e.worker === shared && e.kind === 'start').map((e) => e.tag),
    ['holder', 'queued', 'repair', 'holder']);
  assert.equal(f.peak(shared), 1);
});

test('旧库异常限额按一执行，排队归属变更或工人停用时跳过启动并释放名额', async (t) => {
  const f = fixture(t);
  const shared = f.worker('旧配置');
  const replacement = f.worker('接手');
  db.prepare('UPDATE workers SET max_concurrency = ? WHERE id = ?').run('旧库异常值', shared);
  const task = f.task([item(shared, 'first'), item(shared, 'stale'), item(shared, 'third'), item(shared, 'disabled')]);
  const running = runApprovedTask(task);
  const first = await f.started('first');
  pending(task, 'stale');
  pending(task, 'third');
  store.updateSubtask(subtask(task, 'stale').id, { workerId: replacement });
  f.release(first);
  const third = await f.started('third');
  pending(task, 'stale');
  pending(task, 'disabled');
  store.updateWorkerStatus(shared, 'DISABLED', null);
  f.release(third);
  await running;
  status(task, 'PAUSED_ATTENTION');
  const stale = subtask(task, 'stale');
  assert.equal(stale.workerId, replacement);
  assert.equal(stale.status, 'PENDING');
  assert.equal(stale.errorMessage, null);
  const disabled = subtask(task, 'disabled');
  assert.equal(disabled.status, 'FAILED');
  assert.equal(disabled.worktreePath, null);
  assert.deepEqual(f.history().filter((e) => e.kind === 'start').map((e) => e.tag), ['first', 'third']);

  store.updateWorkerStatus(shared, 'AVAILABLE', null);
  resumeApprovedTask(task.id);
  const [reassigned, enabled] = await Promise.all([f.started('stale'), f.started('disabled')]);
  assert.equal(reassigned.worker, replacement);
  f.release(reassigned);
  f.release(enabled);
  await until(() => !hasActiveExecution(task.id), '恢复尚未执行的两项');
  status(task, 'DONE');
  assert.equal(f.peak(shared), 1);
});

test('历史子任务续接与正常派发共用名额，队中会话被替换时只允许新会话启动', async (t) => {
  const f = fixture(t);
  const shared = f.worker('续接');
  const normal = f.task([item(shared, 'holder')]);
  const legacy = f.task([item(shared, 'legacy')], true);
  const site = subtask(legacy, 'legacy');
  const cwd = store.getRepo(legacy.repoId)!.path;
  store.updateSubtask(site.id, { sessionId: '历史会话', worktreePath: cwd });
  assert.equal(legacy.executionRunId, null);
  const input = { mode: 'subtask_resume' as const, subtaskId: site.id, message: '工单编号=chat' };
  const running = runApprovedTask(normal);
  const holder = await f.started('holder');
  const stale = assert.rejects(chatWithSupervisor(legacy.id, input), { statusCode: 409 });
  assert.ok(hasActiveSupervisorChat(legacy.id));
  await assert.rejects(chatWithSupervisor(legacy.id, input), { statusCode: 409 });
  store.updateSubtask(site.id, { sessionId: '替换后的会话' });
  f.release(holder);
  await stale;
  assert.equal(subtask(legacy, 'legacy').sessionId, '替换后的会话');
  assert.equal(f.history().filter((e) => e.tag === 'chat').length, 0);

  const valid = chatWithSupervisor(legacy.id, input);
  f.release(await f.started('chat'));
  assert.equal((await valid).content, '工人回复');
  await running;
  assert.equal(f.peak(shared), 1);
});

test('恢复损坏工作树时抛出异常，后继同波子任务仍可取得名额并恢复原现场', async (t) => {
  const f = fixture(t);
  const w = f.worker('恢复');
  const task = f.task([item(w, 'broken'), item(w, 'successor')]);
  const firstRun = runApprovedTask(task);
  f.release(await f.started('broken'), '失败');
  f.release(await f.started('successor'), '失败');
  await firstRun;
  status(task, 'PAUSED_ATTENTION');
  const broken = subtask(task, 'broken');
  const successor = subtask(task, 'successor');
  assert.ok(broken.worktreePath && successor.worktreePath);
  renameSync(broken.worktreePath, broken.worktreePath + '-移走');

  resumeApprovedTask(task.id);
  const second = await f.started('successor', 2);
  assert.equal(subtask(task, 'broken').status, 'FAILED');
  assert.notEqual(subtask(task, 'broken').errorMessage, broken.errorMessage);
  assert.equal(subtask(task, 'successor').worktreePath, successor.worktreePath);
  f.release(second);
  await until(() => !hasActiveExecution(task.id), '现场损坏后其余工作完成');
  assert.equal(subtask(task, 'successor').status, 'DONE');
  status(task, 'PAUSED_ATTENTION');
  assert.deepEqual(f.history().filter((e) => e.kind === 'start').map((e) => e.tag),
    ['broken', 'successor', 'successor']);
  assert.equal(f.peak(w), 1);
});

test('转派立即受理并保留旧审查，等待期间移走工作树不会撤销原分派和成果', async (t) => {
  const f = fixture(t);
  const original = f.worker('原工人');
  const target = f.worker('接手');
  const repair = f.task([item(original, 'reviewed'), item(original, 'unfinished')]);
  const firstRun = runApprovedTask(repair);
  f.release(await f.started('reviewed'));
  f.release(await f.started('unfinished'), '失败');
  await firstRun;
  status(repair, 'PAUSED_ATTENTION');
  const before = subtask(repair, 'reviewed');
  assert.equal(before.status, 'DONE');
  assert.ok(before.reviewedSha && before.worktreePath && before.diffText);

  const normal = f.task([item(target, 'holder'), item(target, 'follow', 2)]);
  const running = runApprovedTask(normal);
  const holder = await f.started('holder');
  const action = { type: 'reassign_subtask', subtaskId: before.id, targetWorkerId: target };
  await dispatchSupervisorAction(repair.id, action);
  assert.ok(hasActiveExecution(repair.id));
  await assert.rejects(dispatchSupervisorAction(repair.id, action), { statusCode: 409 });
  function assertPreserved() {
    const current = subtask(repair, 'reviewed');
    assert.equal(current.status, 'DONE');
    assert.equal(current.workerId, original);
    assert.equal(current.reviewedSha, before.reviewedSha);
    assert.equal(current.diffText, before.diffText);
    assert.equal(current.worktreePath, before.worktreePath);
    assert.equal(current.executionId, before.executionId);
  }
  assertPreserved();
  renameSync(before.worktreePath, before.worktreePath + '-移走');
  f.release(holder);
  f.release(await f.started('follow'));
  await running;
  await until(() => !hasActiveExecution(repair.id), '失效转派释放预留');
  assertPreserved();
  status(normal, 'DONE');
  assert.deepEqual(f.history().filter((e) => e.worker === target && e.kind === 'start').map((e) => e.tag),
    ['holder', 'follow']);
});

test('等待名额期间父任务进入验收，过期派发退出后保留验收状态与报告', async (t) => {
  const f = fixture(t);
  const shared = f.worker('共享');
  const other = f.worker('同波见证');
  const normal = f.task([item(shared, 'holder')]);
  const waiting = f.task([item(shared, 'stale'), item(other, 'witness')]);
  const running = runApprovedTask(normal);
  const holder = await f.started('holder');
  const obsolete = runApprovedTask(waiting);
  f.release(await f.started('witness'));
  await until(() => subtask(waiting, 'witness').status === 'DONE', '同波其余任务退出');
  pending(waiting, 'stale');
  const summaryReport = '验收流程已接管，正在核验交付。';
  store.updateTask(waiting.id, { status: 'VERIFYING', summaryReport });
  f.release(holder);
  await Promise.all([running, obsolete]);
  status(waiting, 'VERIFYING');
  assert.equal(store.getTask(waiting.id)!.summaryReport, summaryReport);
  assert.equal(subtask(waiting, 'stale').status, 'PENDING');
  assert.equal(subtask(waiting, 'stale').worktreePath, null);
  assert.equal(hasActiveExecution(waiting.id), false);
  assert.ok(f.history().every((e) => e.tag !== 'stale'));
});

for (const [workerStatus, reason] of [['DISABLED', '已停用'], ['AUTH_EXPIRED', '鉴权已过期']] as const) {
  test(`公开接口标记工人${reason}时，立即拒绝普通派发、历史续聊和已受理的监工动作`, async (t) => {
    const f = fixture(t);
    const workerId = f.worker('共享');
    const original = f.worker('原工人');
    const normal = f.task([item(workerId, 'holder'), item(workerId, 'waiting')]);
    const repair = f.task([item(original, 'repair')]);
    const legacy = f.task([item(workerId, 'legacy')], true);
    const site = subtask(legacy, 'legacy');
    store.updateSubtask(site.id, { sessionId: '历史会话', worktreePath: store.getRepo(legacy.repoId)!.path });
    const chatInput = { mode: 'subtask_resume' as const, subtaskId: site.id, message: '工单编号=chat' };
    const action = { type: 'reassign_subtask', subtaskId: subtask(repair, 'repair').id, targetWorkerId: workerId,
      binding: actionBinding(repair, subtask(repair, 'repair')) };
    const message = new RegExp(`${reason}.*转派`);

    const running = runApprovedTask(normal);
    const holder = await f.started('holder');
    pending(normal, 'waiting');
    const chatResult = chatWithSupervisor(legacy.id, chatInput).catch((error: unknown) => error);
    assert.ok(hasActiveSupervisorChat(legacy.id));
    const accepted = await post(`/api/tasks/${repair.id}/actions`, action);
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.ok(hasActiveExecution(repair.id));

    await updateWorker(workerId, { status: workerStatus });
    await until(() => subtask(normal, 'waiting').status === 'FAILED' && !hasActiveSupervisorChat(legacy.id) &&
      !hasActiveExecution(repair.id), '工人状态变更后等待者退出', 5_000);
    const chatError = await chatResult;
    assert.ok(chatError instanceof ChatRequestError);
    assert.equal(chatError.statusCode, 409);
    assert.match(chatError.message, message);
    assert.equal(subtask(legacy, 'legacy').sessionId, '历史会话');
    assert.equal(subtask(normal, 'waiting').worktreePath, null);
    assert.match(subtask(normal, 'waiting').errorMessage!, message);
    assert.equal(subtask(repair, 'repair').workerId, original);
    assert.ok(store.listLogs(repair.id).some((entry) => entry.level === 'error' &&
      entry.message.includes('排队的监工派工未执行') && message.test(entry.message)));
    const immediate = await post(`/api/tasks/${repair.id}/actions`, action);
    assert.equal(immediate.statusCode, 409, immediate.body);
    assert.match(immediate.json().error, message);
    assert.equal(hasActiveExecution(repair.id), false);
    assert.deepEqual(f.history().map(({ kind, tag }) => [kind, tag]), [['start', 'holder']]);

    f.release(holder);
    await running;
    status(normal, 'PAUSED_ATTENTION');
  });
}

test('运行中的工人返回 401 后，写库并在归还名额之前通知等待者，重置后可再次派发', async (t) => {
  const f = fixture(t);
  const workerId = f.worker('鉴权');
  const task = f.task([item(workerId, 'holder'), item(workerId, 'waiting')]);
  const running = runApprovedTask(task);
  const holder = await f.started('holder');
  pending(task, 'waiting');
  let waitingAtNotification: string | undefined;
  const observe = ({ type }: { type: string }) => {
    if (type !== 'workers_updated') return;
    // 队列收到通知时已安排处理拒绝。若只在归还名额时拒绝，本次检查会先于等待者恢复。
    queueMicrotask(() => { waitingAtNotification = subtask(task, 'waiting').status; });
  };
  hubEvents.on('event', observe);
  try {
    f.release(holder, '鉴权过期');
    await running;
  } finally {
    hubEvents.off('event', observe);
  }
  assert.equal(store.getWorker(workerId)?.status, 'AUTH_EXPIRED');
  assert.match(store.getWorker(workerId)?.lastError ?? '', /鉴权失败或登录已过期/);
  assert.equal(waitingAtNotification, 'FAILED');
  assert.match(subtask(task, 'waiting').errorMessage!, /鉴权已过期.*转派/);
  assert.ok(f.history().every((event) => event.tag !== 'waiting'));
  status(task, 'PAUSED_ATTENTION');

  await resetWorker(workerId);
  resumeApprovedTask(task.id);
  f.release(await f.started('holder', 2));
  f.release(await f.started('waiting'));
  await until(() => !hasActiveExecution(task.id), '重置后完成原波次');
  status(task, 'DONE');
});

test('扩容立即按队首补位，缩容后保留在跑进程并按新限额继续派发', async (t) => {
  const f = fixture(t);
  const workerId = f.worker('调整容量');
  const task = f.task([item(workerId, 'first'), item(workerId, 'second'), item(workerId, 'third')]);
  const running = runApprovedTask(task);
  const first = await f.started('first');
  pending(task, 'second');
  pending(task, 'third');

  await updateWorker(workerId, { maxConcurrency: 2 });
  const second = await f.started('second', 1, 5_000);
  assert.deepEqual(f.history().map(({ kind, tag }) => [kind, tag]), [['start', 'first'], ['start', 'second']]);
  pending(task, 'third');

  await updateWorker(workerId, { maxConcurrency: 1 });
  f.release(first);
  await until(() => subtask(task, 'first').status === 'DONE', '缩容时首个工人正常完成');
  assert.equal(subtask(task, 'second').status, 'RUNNING');
  pending(task, 'third');
  assert.ok(f.history().every((event) => event.tag !== 'third'));
  f.release(second);
  f.release(await f.started('third'));
  await running;
  status(task, 'DONE');
  assert.equal(f.peak(workerId), 2);
});

test('没有队列的工人停用后，首次派发立即失败并释放预留', async (t) => {
  const f = fixture(t);
  const workerId = f.worker('尚未派发');
  const task = f.task([item(workerId, 'first')]);
  await updateWorker(workerId, { status: 'DISABLED' });
  await runApprovedTask(task);
  await nextTurn();
  status(task, 'PAUSED_ATTENTION');
  assert.equal(subtask(task, 'first').status, 'FAILED');
  assert.match(subtask(task, 'first').errorMessage!, /已停用.*转派/);
  assert.equal(subtask(task, 'first').worktreePath, null);
  assert.equal(hasActiveExecution(task.id), false);

  const action = { type: 'rework_subtask', subtaskId: subtask(task, 'first').id, instruction: '恢复执行',
    binding: actionBinding(task, subtask(task, 'first')) };
  const immediate = await post(`/api/tasks/${task.id}/actions`, action);
  assert.equal(immediate.statusCode, 409, immediate.body);
  assert.match(immediate.json().error, /已停用.*转派/);
  assert.equal(hasActiveExecution(task.id), false);
  assert.deepEqual(f.history(), []);
});
