import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { runCliWorker } from '../src/adapters/index.js';
import type { ProposalSubtaskInput, SubtaskRecord, TaskRecord, WorkerProfile } from '../src/types.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hub-pause-'));
const env = {
  AGENT_HUB_DATA_DIR: path.join(root, 'data'),
  AGENT_HUB_WORKTREES_DIR: path.join(root, 'trees'),
  HUB_PAUSE_ROOT: root,
};
const originalEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
Object.assign(process.env, env);
const { db, store } = await import('../src/db.js');
const { registerApplication } = await import('../src/application.js');
const { hasActiveExecution } = await import('../src/orchestrator.js');

const app = Fastify();
const windows = process.platform === 'win32';
const trace = path.join(root, 'calls.jsonl');
const release = path.join(root, 'release');
const taskIds = new Set<string>();
const timeout = 90_000;
const processStopTimeout = 5_000;

type Call = { job: string; cwd: string; pid: number; args: string[]; lastMessage?: string; sha?: string; scriptPid?: number };
type TaskDetail = { task: TaskRecord; subtasks: SubtaskRecord[] };
type PauseResult = { ok: boolean; status: string; pausedSubtasks: number; draining: boolean };

// 每次启动先记录进程和参数。首轮阻塞只允许暂停请求结束进程，放行文件供失败后的清理使用。
const mockScript = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = process.env.HUB_PAUSE_ROOT;
const trace = path.join(root, 'calls.jsonl');
const args = ['exec', ...process.argv.slice(2)];
const cwd = process.cwd();
function record(job, extra = {}) {
  fs.appendFileSync(trace, JSON.stringify({ job, cwd, pid: process.pid, args, ...extra }) + '\n', 'utf8');
}
function hold(job) {
  const limit = Date.now() + 90000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(path.join(root, 'release')) && !fs.existsSync(path.join(root, 'release-' + job))) {
    if (Date.now() >= limit) throw new Error('模拟进程等待放行超时');
    Atomics.wait(wait, 0, 0, 25);
  }
}
if (path.basename(__filename) === 'verify.cjs') {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(fs.readFileSync('verify-delivery.txt', 'utf8'), '已交付');
  fs.writeFileSync('verify-scratch.txt', '验收生成文件', 'utf8');
  const retry = fs.readFileSync(trace, 'utf8').includes('"job":"验收"');
  if (!retry && process.platform === 'win32') {
    record('验收', { sha, pid: process.ppid, scriptPid: process.pid });
    process.exitCode = 42;
  } else {
    record('验收', { sha });
    if (!retry) hold('verify');
  }
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  const job = /^模拟工单：([a-z-]+)$/m.exec(prompt)?.[1];
  assert.ok(job, '缺少模拟工单');
  const lastMessage = args[args.indexOf('-o') + 1];
  const file = job + '.txt';
  const blocked = job === 'adapter' || job.endsWith('-hold');
  const resumed = args[1] === 'resume';
  if (blocked && resumed) {
    assert.equal(fs.readFileSync(file, 'utf8'), '暂停前已写入\n');
    fs.appendFileSync(file, '续跑已完成', 'utf8');
  } else if (job !== 'adapter') {
    fs.writeFileSync(file, blocked ? '暂停前已写入\n' : '已交付', 'utf8');
  }
  fs.writeFileSync(lastMessage, '已输出正文', 'utf8');
  record(job, { lastMessage });
  fs.writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'session-' + job }) + '\n');
  if (job === 'batch-failure') throw new Error('模拟编译失败');
  if (blocked && !resumed) hold(job);
}
`;

function calls(job: string): Call[] {
  return readFileSync(trace, 'utf8').split('\n').slice(0, -1)
    .map((line) => JSON.parse(line) as Call).filter((call) => call.job === job);
}

async function until<T>(read: () => T | undefined, label: string, waitMs = 40_000): Promise<T> {
  const deadline = Date.now() + waitMs;
  do {
    const value = read();
    if (value !== undefined) return value;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error('等待超时：' + label);
}

function stopped(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw error;
  }
}

before(async () => {
  writeFileSync(trace, '', 'utf8');
  writeFileSync(path.join(root, 'exec'), mockScript, 'utf8');
  // 启动入口会探测已登记的 CLI。隔离库中的预置工人也指向模拟程序。
  for (const worker of store.listWorkers()) {
    store.upsertWorker({ ...worker, engine: 'custom', commandPath: process.execPath, envVars: {}, extraArgs: [] });
  }
  await app.register(registerApplication, { port: 0 });
});

after(async () => {
  writeFileSync(release, '', 'utf8');
  try {
    await until(() => [...taskIds].every((id) => !hasActiveExecution(id)) || undefined, '编排收尾');
    await nextTurn();
  } finally {
    await app.close();
    db.close();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function mockWorker(id: string): WorkerProfile {
  // 模拟 CLI 的 exec 子命令由工作树中的同名 Node 脚本接收。
  return store.upsertWorker({
    ...codexTestWorker(id),
    model: 'mock-initial', reasoningEffort: '', permission: 'workspace-write', maxConcurrency: 1,
    systemPrompt: '', envVars: { CODEX_HOME: root },
  });
}

function repository(verify = false) {
  const cwd = mkdtempSync(path.join(root, 'repo-'));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', '暂停测试');
  git('config', 'user.email', 'pause@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(path.join(cwd, 'baseline.txt'), '测试基线', 'utf8');
  writeFileSync(path.join(cwd, 'exec'), mockScript, 'utf8');
  if (verify) writeFileSync(path.join(cwd, 'verify.cjs'), mockScript, 'utf8');
  git('add', '.');
  git('commit', '-m', '建立测试基线');
  const repo = store.createRepo({
    path: cwd, name: path.basename(cwd), defaultBranch: 'main',
    // Windows 首轮由校验命令所在的 shell 等待暂停，Node 写完候选证据后已退出。
    verifyCommand: verify ? (windows
      ? 'node verify.cjs & if errorlevel 42 (pause >nul) else if errorlevel 1 (exit /b 1)'
      : 'exec node verify.cjs') : '',
  });
  const worktrees = () => git('worktree', 'list', '--porcelain').split('\n')
    .filter((line) => line.startsWith('worktree ')).map((line) => path.resolve(line.slice(9).trimEnd()));
  return { cwd, git, base: git('rev-parse', 'main'), repoId: repo.id, worktrees };
}

async function api<T>(method: 'GET' | 'POST', url: string, payload?: object, status = 200): Promise<T> {
  const response = await app.inject({ method, url, payload, headers: { host: 'localhost' } });
  assert.equal(response.statusCode, status, `${method} ${url} ${response.body}`);
  return response.json<T>();
}

async function proposal(repoId: string, ...subtasks: ProposalSubtaskInput[]) {
  const task = store.createTask({ repoId, title: '暂停续跑', requirement: '按清单交付', architectDriver: 'manual' });
  taskIds.add(task.id);
  const url = '/api/tasks/' + task.id;
  await api('POST', url + '/proposal', { proposalMarkdown: '按波次交付', subtasks });
  return {
    id: task.id,
    url,
    approve: () => api('POST', url + '/approve', { proposalVersion: store.getTask(task.id)!.proposalVersion, allowUnverified: true }),
    pause: (status = 200) => api<PauseResult>('POST', url + '/pause', undefined, status),
    resume: () => api('POST', url + '/resume'),
    detail: () => api<TaskDetail>('GET', url),
    settled: async () => {
      await until(() => !hasActiveExecution(task.id) || undefined, '任务退场 ' + task.id);
      return api<TaskDetail>('GET', url);
    },
  };
}

function item(job: string, worker: WorkerProfile, wave = 1): ProposalSubtaskInput {
  return { title: job, prompt: '模拟工单：' + job, workerId: worker.id, wave, ownedPaths: [job + '.txt'], maxRetries: 0 };
}

function workerStarted(taskId: string, job: string): Promise<Call> {
  return until(() => {
    const subtask = store.listSubtasks(taskId).find((entry) => entry.title === job);
    if (subtask && store.listLogsBySource(taskId, subtask.id).some((log) =>
      log.level === 'stdout' && log.message.includes('session-' + job))) return calls(job)[0];
  }, '工人已输出会话 ' + job);
}

// 模型配置钩子由启动入口安装。用同一临时库启动服务，覆盖真正的 PATCH 路由。
async function patchModels(subtasks: SubtaskRecord[]) {
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const server = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: { ...process.env, PORT: '0' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout.on('data', (chunk) => { output += chunk; });
  server.stderr.on('data', (chunk) => { output += chunk; });
  server.on('error', (error) => { output += error.message; });
  let closed = false;
  const stopped = new Promise<void>((resolve) => server.once('close', () => { closed = true; resolve(); }));
  try {
    const origin = await until(() => {
      assert.ok(!closed, '模型配置测试服务提前退出：' + output);
      return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    }, '模型配置测试服务启动');
    const catalog = await fetch(origin + '/api/cli/models', { signal: AbortSignal.timeout(10_000) });
    assert.equal(catalog.status, 200);
    await catalog.json();
    for (const subtask of subtasks) {
      const config = { model: 'mock-' + subtask.status.toLowerCase(), reasoningEffort: 'high' };
      const response = await fetch(origin + '/api/subtasks/' + subtask.id, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(config),
        signal: AbortSignal.timeout(10_000),
      });
      const saved = await response.json() as SubtaskRecord;
      assert.equal(response.status, 200, JSON.stringify(saved));
      assert.deepEqual([saved.status, saved.model, saved.reasoningEffort], [subtask.status, config.model, config.reasoningEffort]);
    }
  } finally {
    if (!closed) server.kill();
    await stopped;
  }
}

test('CLI 中止长驻进程，保留会话且清除正文临时文件', { timeout }, async () => {
  const controller = new AbortController();
  let output = '';
  let result: Awaited<ReturnType<typeof runCliWorker>> | undefined;
  const running = runCliWorker({
    worker: mockWorker('adapter-worker'), cwd: root, prompt: '模拟工单：adapter', signal: controller.signal,
    onLog: (_level, line) => { output += line; },
  }).then((value) => { result = value; });
  try {
    await until(() => output.includes('session-adapter') || undefined, 'CLI 已输出会话');
    const [call] = calls('adapter');
    assert.equal(stopped(call.pid), false);
    assert.ok(call.lastMessage);
    assert.ok(existsSync(call.lastMessage));

    controller.abort();
    const aborted = await until(() => result, 'CLI 中止后退出', processStopTimeout);
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.exitCode, 130);
    assert.equal(aborted.sessionId, 'session-adapter');
    await until(() => stopped(call.pid) || undefined, 'CLI 子进程已终止', processStopTimeout);
    assert.equal(existsSync(call.lastMessage), false);
  } finally {
    controller.abort();
    writeFileSync(path.join(root, 'release-adapter'), '', 'utf8');
    await running;
  }
});

test('暂停保留已完成成果和运行现场，取消同工人排队并原地继续', { timeout }, async () => {
  const repo = repository();
  const worker = mockWorker('wave-worker');
  const task = await proposal(repo.repoId, item('wave-done', worker), item('wave-hold', worker, 2), item('wave-queued', worker, 2));
  await task.pause(409);
  await task.approve();
  const call = await workerStarted(task.id, 'wave-hold');
  const beforePause = await task.detail();
  assert.equal(beforePause.task.status, 'RUNNING');
  const [done, running, queued] = beforePause.subtasks;
  assert.deepEqual(beforePause.subtasks.map((s) => s.status), ['DONE', 'RUNNING', 'PENDING']);
  assert.equal(queued.worktreePath, null);
  assert.equal(calls('wave-queued').length, 0);

  assert.deepEqual(await task.pause(), { ok: true, status: 'PAUSED', pausedSubtasks: 1, draining: false });
  await until(() => stopped(call.pid) || undefined, '运行中的工人已终止', processStopTimeout);
  const paused = await task.detail();
  const [completed, checkpoint, waiting] = paused.subtasks;
  assert.equal(paused.task.status, 'PAUSED');
  assert.deepEqual(completed, done);
  assert.deepEqual(waiting, queued);
  assert.equal(calls('wave-queued').length, 0);
  assert.equal(checkpoint.status, 'PAUSED');
  assert.equal(checkpoint.errorMessage, null);
  assert.equal(checkpoint.sessionId, 'session-wave-hold');
  assert.ok(checkpoint.worktreePath);
  assert.equal(checkpoint.worktreePath, running.worktreePath);
  assert.ok(checkpoint.worktreePath.startsWith('worktrees/'));
  assert.equal(store.getSubtask(checkpoint.id)?.worktreePath, call.cwd);
  assert.equal(readFileSync(path.join(call.cwd, 'wave-hold.txt'), 'utf8'), '暂停前已写入\n');
  assert.equal(repo.git('rev-parse', 'main'), repo.base);
  assert.deepEqual(await task.pause(), { ok: true, status: 'PAUSED', pausedSubtasks: 0, draining: false });
  assert.deepEqual(await task.detail(), paused);

  await patchModels([checkpoint, waiting]);
  await task.resume();
  const final = await task.settled();
  assert.equal(final.task.status, 'DONE', final.task.summaryReport);
  assert.equal(final.task.executionRunId, paused.task.executionRunId);
  assert.equal(final.task.mergeCommit, repo.git('rev-parse', 'main'));
  assert.deepEqual(final.subtasks.map((s) => s.status), ['DONE', 'DONE', 'DONE']);
  assert.equal(final.subtasks[0].reviewedSha, done.reviewedSha);
  assert.equal(final.subtasks[1].sessionId, checkpoint.sessionId);
  assert.equal(calls('wave-done').length, 1);
  const attempts = calls('wave-hold');
  assert.equal(attempts.length, 2);
  const [, resumed] = attempts;
  assert.equal(resumed.cwd, call.cwd);
  const sessionArg = resumed.args.indexOf('--');
  assert.ok(sessionArg >= 0);
  assert.equal(resumed.args[sessionArg + 1], checkpoint.sessionId);
  assert.equal(resumed.args[1], 'resume');
  const pendingCalls = calls('wave-queued');
  assert.equal(pendingCalls.length, 1);
  for (const [attempt, model] of [[resumed, 'mock-paused'], [pendingCalls[0], 'mock-pending']] as const) {
    assert.equal(attempt.args[attempt.args.indexOf('-m') + 1], model);
    assert.ok(attempt.args.includes('model_reasoning_effort=high'));
  }
  assert.equal(repo.git('show', 'main:wave-done.txt'), '已交付');
  assert.equal(repo.git('show', 'main:wave-hold.txt'), '暂停前已写入\n续跑已完成');
  assert.equal(repo.git('show', 'main:wave-queued.txt'), '已交付');
  await task.pause(409);
});

test('暂停最终验收会停止校验并清理候选，继续后重新验收再发布', { timeout }, async (t) => {
  const repo = repository(true);
  const task = await proposal(repo.repoId, item('verify-delivery', mockWorker('verify-worker')));
  await task.approve();
  const first = await until(() => calls('验收')[0], '候选校验已启动');
  if (first.scriptPid) {
    const scriptPid = first.scriptPid;
    t.after(() => {
      if (hasActiveExecution(task.id) && !stopped(first.pid)) process.kill(first.pid);
    });
    await until(() => stopped(scriptPid) || undefined, '验收脚本已交接给等待中的校验进程');
  }
  const beforePause = await task.detail();
  assert.equal(beforePause.task.status, 'VERIFYING');
  assert.equal(beforePause.subtasks[0].status, 'DONE');
  assert.ok(repo.worktrees().includes(path.resolve(first.cwd)));
  assert.ok(existsSync(path.join(first.cwd, 'verify-scratch.txt')));
  assert.equal(stopped(first.pid), false);

  assert.deepEqual(await task.pause(), { ok: true, status: 'PAUSED', pausedSubtasks: 0, draining: false });
  await until(() => stopped(first.pid) || undefined, '验收子进程已终止', processStopTimeout);
  const paused = await task.detail();
  assert.equal(paused.task.status, 'PAUSED', paused.task.summaryReport);
  assert.deepEqual(paused.subtasks, beforePause.subtasks);
  assert.equal(paused.task.mergeCommit, null);
  assert.equal(repo.git('rev-parse', 'main'), repo.base);
  assert.equal(repo.git('ls-tree', '--name-only', 'main', '--', 'verify-delivery.txt'), '');
  assert.equal(existsSync(first.cwd), false);
  assert.ok(!repo.worktrees().includes(path.resolve(first.cwd)));

  await task.resume();
  const final = await task.settled();
  assert.equal(final.task.status, 'DONE', final.task.summaryReport);
  const attempts = calls('验收');
  assert.equal(attempts.length, 2);
  const [, second] = attempts;
  assert.notEqual(second.cwd, first.cwd);
  assert.equal(repo.git('rev-parse', 'main'), second.sha);
  assert.equal(final.task.mergeCommit, second.sha);
  assert.equal(calls('verify-delivery').length, 1);
  assert.equal(repo.git('show', 'main:verify-delivery.txt'), '已交付');
  assert.equal(repo.git('ls-tree', '--name-only', 'main', '--', 'verify-scratch.txt'), '');
  assert.equal(existsSync(second.cwd), false);
});

test('批量暂停仅处理运行任务，批量继续仅恢复手动暂停的任务', { timeout }, async () => {
  const shared = mockWorker('batch-shared');
  const active = await proposal(repository().repoId, item('batch-active-hold', shared));
  const manual = await proposal(repository().repoId,
    item('batch-queued', shared), item('batch-manual-hold', mockWorker('batch-manual')));
  const fault = await proposal(repository().repoId, item('batch-failure', mockWorker('batch-fault')));
  await active.approve();
  const holder = await workerStarted(active.id, 'batch-active-hold');
  await manual.approve();
  await workerStarted(manual.id, 'batch-manual-hold');
  assert.deepEqual((await manual.detail()).subtasks.map((s) => s.status), ['PENDING', 'RUNNING']);
  // 另一任务仍占用共享槽位，排队项必须主动取消才能在本次暂停请求内退场。
  assert.deepEqual(await manual.pause(), { ok: true, status: 'PAUSED', pausedSubtasks: 1, draining: false });
  const manuallyPaused = await manual.detail();
  assert.equal(manuallyPaused.task.status, 'PAUSED');
  assert.deepEqual(manuallyPaused.subtasks.map((s) => s.status), ['PENDING', 'PAUSED']);
  assert.equal(calls('batch-queued').length, 0);
  assert.equal(stopped(holder.pid), false);

  await fault.approve();
  const failed = await fault.settled();
  assert.equal(failed.task.status, 'PAUSED_ATTENTION', failed.task.summaryReport);
  assert.equal(failed.subtasks[0].status, 'FAILED');
  assert.equal((await active.detail()).task.status, 'RUNNING');
  assert.deepEqual(await api('POST', '/api/tasks/pause-all'), { ok: true, pausedIds: [active.id], failed: [] });
  assert.equal((await active.detail()).task.status, 'PAUSED');
  assert.deepEqual(await manual.detail(), manuallyPaused);
  assert.deepEqual(await fault.detail(), failed);

  const result = await api<{ ok: boolean; resumedIds: string[]; failed: unknown[] }>('POST', '/api/tasks/resume-all');
  assert.deepEqual({ ...result, resumedIds: result.resumedIds.sort() }, {
    ok: true, resumedIds: [active.id, manual.id].sort(), failed: [],
  });
  for (const task of [manual, active]) {
    const final = await task.settled();
    assert.equal(final.task.status, 'DONE', final.task.summaryReport);
    for (const subtask of final.subtasks) assert.equal(subtask.status, 'DONE');
  }
  assert.equal(calls('batch-queued').length, 1);
  assert.deepEqual(await fault.detail(), failed);
  assert.equal(calls('batch-failure').length, 1);
});

test('重启恢复保留手动暂停状态和断点，仅标记真正中断的轮次', { timeout }, async () => {
  const repo = repository();
  const worker = mockWorker('restart-worker');
  const task = await proposal(repo.repoId, item('restart-hold', worker));
  await task.approve();
  await workerStarted(task.id, 'restart-hold');
  await task.pause();
  const paused = await task.settled();
  assert.equal(paused.task.status, 'PAUSED');
  const [checkpoint] = paused.subtasks;
  assert.equal(checkpoint.status, 'PAUSED');
  assert.equal(checkpoint.errorMessage, null);
  assert.equal(checkpoint.sessionId, 'session-restart-hold');
  assert.ok(checkpoint.worktreePath);

  const interrupted = await proposal(repo.repoId, item('restart-interrupted', worker));
  store.approveProposal(interrupted.id, store.getTask(interrupted.id)!.proposalVersion);
  const [orphan] = store.listSubtasks(interrupted.id);
  store.updateSubtask(orphan.id, { status: 'RUNNING' });

  assert.equal(store.recoverInterruptedRuns(), 1);
  assert.equal((await interrupted.detail()).task.status, 'PAUSED_ATTENTION');
  assert.equal(store.getSubtask(orphan.id)?.status, 'FAILED');
  assert.deepEqual(await task.detail(), paused);
  assert.equal(readFileSync(path.join(store.getSubtask(checkpoint.id)!.worktreePath!, 'restart-hold.txt'), 'utf8'), '暂停前已写入\n');
  assert.equal(store.recoverInterruptedRuns(), 0);
});
