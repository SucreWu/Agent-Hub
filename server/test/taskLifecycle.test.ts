import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ProposalSubtaskInput, SubtaskRecord, TaskRecord } from '../src/types.js';

type Detail = { task: TaskRecord; subtasks: SubtaskRecord[] };
type Dispatch = { file: string; event: '开始' | '提交'; sha: string; pid: number };
type Candidate = { sha: string; target: string; cwd: string };
const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const timeout = 180_000;

// 工人从真实标准输入领取文件。第一项持有名额，直到测试确认同波的独立工人已完成。
const workerScript = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = process.env.HUB_TEST_ROOT;
const prompt = fs.readFileSync(0, 'utf8');
const file = /^交付文件：([a-z]+\.txt)$/m.exec(prompt)?.[1];
if (!file) throw new Error('工单缺少交付文件');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
const record = event => fs.appendFileSync(path.join(root, 'dispatch.jsonl'),
  JSON.stringify({ file, event, sha: git('rev-parse', 'HEAD'), pid: process.pid }) + '\n', 'utf8');
record('开始');
const repairStarted = path.join(root, 'repair-started');
if (['scope.txt', 'progress.txt'].includes(file) && prompt.includes('本轮自动返工') && !fs.existsSync(repairStarted)) {
  if (file === 'progress.txt') fs.writeFileSync('allowed.txt', '中断前未暂存的成果', 'utf8');
  fs.writeFileSync(repairStarted, '', 'utf8');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 180000;
  while (!fs.existsSync(path.join(root, 'release'))) {
    if (Date.now() >= deadline) throw new Error('等待自动返工中断超时');
    Atomics.wait(wait, 0, 0, 25);
  }
  process.exit(0);
}
if (file === 'progress.txt' && fs.existsSync(repairStarted)) {
  if (fs.readFileSync('allowed.txt', 'utf8') !== '中断前未暂存的成果') throw new Error('未保留返工进展');
  fs.unlinkSync(file);
  process.exit(0);
}
if (file === 'first.txt') {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 180000;
  while (!fs.existsSync(path.join(root, 'release'))) {
    if (Date.now() >= deadline) throw new Error('等待首项放行超时');
    Atomics.wait(wait, 0, 0, 25);
  }
}
fs.writeFileSync(file, '工人交付 ' + file, 'utf8');
if (git('status', '--porcelain', '--', file)) {
  git('add', '--', file);
  git('commit', '-m', '工人自行提交 ' + file);
  record('提交');
}
`;

// 在校验命令自己的工作目录检查交付物，将发布前的两个引用写到仓库外。
const verifyScript = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const rev = ref => execFileSync('git', ['rev-parse', ref], { encoding: 'utf8', windowsHide: true }).trim();
fs.writeFileSync(path.join(process.env.HUB_TEST_ROOT, 'candidate.json'), JSON.stringify({
  sha: rev('HEAD'), target: rev('refs/heads/main'), cwd: process.cwd(),
}), { encoding: 'utf8', flag: 'wx' });
for (const file of ['first.txt', 'second.txt', 'peer.txt']) {
  assert.equal(fs.readFileSync(file, 'utf8'), '工人交付 ' + file);
}
assert.equal(fs.existsSync('old.txt'), false);
`;

function item(file: string, workerId = 'shared', allowed = file): ProposalSubtaskInput {
  return { title: '交付 ' + file, prompt: '交付文件：' + file, workerId, wave: 1, ownedPaths: [allowed], maxRetries: 0 };
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, description: string) {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await delay(40);
  } while (Date.now() < end);
  throw new Error('等待超时：' + description);
}

async function fixture(t: TestContext, verifyCommand = 'node verify.cjs') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hub-lifecycle-'));
  const repo = path.join(root, 'repo');
  const trees = path.join(root, 'trees');
  const release = () => writeFileSync(path.join(root, 'release'), '', 'utf8');
  const removeRoot = () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  let stop = async () => {};
  let drain = async () => {};
  t.after(async () => {
    try {
      release();
      try { await drain(); } finally { await stop(); }
    } finally {
      removeRoot();
    }
  });

  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
  }
  git('init', '-b', 'main');
  git('config', 'user.name', '联合验收');
  git('config', 'user.email', 'hub@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repo, 'verify.cjs'), verifyScript, 'utf8');
  git('add', '--', 'verify.cjs');
  git('commit', '-m', '建立验收基线');
  const base = git('rev-parse', 'main');
  const cli = path.join(root, 'worker.cjs');
  writeFileSync(cli, workerScript, 'utf8');
  const trace = path.join(root, 'dispatch.jsonl');
  writeFileSync(trace, '', 'utf8');
  function dispatches(): Dispatch[] {
    return readFileSync(trace, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line));
  }

  let origin: string;
  async function start() {
    const server = spawn(process.execPath, ['--import', 'tsx', entry], {
      env: { ...process.env, PORT: '0', AGENT_HUB_DATA_DIR: path.join(root, 'db'), AGENT_HUB_WORKTREES_DIR: trees,
        HUB_TEST_ROOT: root },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    server.stdout.on('data', (chunk) => { output += chunk; });
    server.stderr.on('data', (chunk) => { output += chunk; });
    server.on('error', (err) => { output += err.message; });
    let stopped = false;
    const closed = new Promise<void>((resolve) => server.once('close', () => { stopped = true; resolve(); }));
    stop = async () => {
      if (!stopped) server.kill();
      await closed;
    };
    origin = await until(() => {
      if (stopped) throw new Error('测试服务启动失败：' + output);
      return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    }, '服务监听临时端口');
  }
  await start();

  async function api<T>(route: string, body?: object, status = 200): Promise<T> {
    const res = await fetch(origin + '/api/' + route, {
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    const value = await res.json();
    assert.equal(res.status, status, route + ' ' + JSON.stringify(value));
    return value as T;
  }
  const repoRecord = await api<{ id: string }>('repos', {
    path: repo, name: '临时验收仓', defaultBranch: 'main', verifyCommand,
  });
  for (const id of ['shared', 'peer']) {
    await api('workers', { id, name: '测试工人 ' + id, engine: 'custom', model: '', commandPath: process.execPath,
      extraArgs: [cli], permission: 'workspace-write', maxConcurrency: 1 });
  }
  const task = await api<TaskRecord>('tasks', {
    repoId: repoRecord.id, title: '联合验收', requirement: '按获批清单交付', architectDriver: 'manual',
  });
  const route = 'tasks/' + task.id;
  const detail = () => api<Detail>(route);
  const publish = async (proposalMarkdown: string, subtasks: ProposalSubtaskInput[]) =>
    api(route + '/proposal', { proposalVersion: (await detail()).task.proposalVersion, proposalMarkdown, subtasks });
  const approve = (page: Detail, status = 200) =>
    api(route + '/approve', { proposalVersion: page.task.proposalVersion, allowUnverified: true, comment: page.task.proposalMarkdown }, status);
  const settled = () => until(async () => {
    const page = await detail();
    return ['RUNNING', 'VERIFYING'].includes(page.task.status) ? undefined : page;
  }, '任务退出执行状态');
  drain = async () => { await settled(); };
  const interruptRepair = async () => {
    await until(() => existsSync(path.join(root, 'repair-started')) ? true : undefined, '自动返工已启动');
    const repair = dispatches().at(-1)!;
    await stop();
    release();
    await until(() => {
      try { process.kill(repair.pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
        throw error;
      }
    }, '中断的模拟工人退出');
    await start();
    return detail();
  };
  return { repo, trees, git, base, detail, publish, approve, settled, release, dispatches, interruptRepair,
    resume: () => api(route + '/resume', {}),
    candidate: path.join(root, 'candidate.json') };
}

test('服务在自动返工时重启，恢复不会重新派发已经拒绝的同一文件树', async (t) => {
  const f = await fixture(t);
  await f.publish('限制自动返工范围', [{ ...item('scope.txt', 'shared', 'allowed.txt'), maxRetries: 2 }]);
  await f.approve(await f.detail());
  const recovered = await f.interruptRepair();
  assert.equal(recovered.task.status, 'PAUSED_ATTENTION');
  assert.equal(recovered.subtasks[0].retryCount, 1);
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.resume();
    const settled = await f.settled();
    assert.equal(settled.task.status, 'PAUSED_ATTENTION');
    assert.match(settled.subtasks[0].errorMessage ?? '', /越界.*scope\.txt/);
    assert.equal(f.dispatches().filter((event) => event.event === '开始').length, 2);
    assert.equal(settled.subtasks[0].retryCount, 1);
  }
  assert.equal(f.git('rev-parse', 'main'), f.base);
});

test('服务在自动返工时重启，工作树已有新进展则保留并继续执行', async (t) => {
  const f = await fixture(t, '');
  await f.publish('保留自动返工进展', [{ ...item('progress.txt', 'shared', 'allowed.txt'), maxRetries: 2 }]);
  await f.approve(await f.detail());
  const recovered = await f.interruptRepair();
  const site = recovered.subtasks[0].worktreePath!;
  assert.match(site, /^worktrees\//);
  assert.match(f.git('-C', path.join(f.trees, site.slice('worktrees/'.length)), 'status', '--porcelain'), /\?\? allowed\.txt/);
  await f.resume();
  const settled = await f.settled();
  assert.equal(settled.task.status, 'DONE', settled.task.summaryReport);
  assert.equal(settled.subtasks[0].retryCount, 1);
  assert.equal(f.dispatches().filter((event) => event.event === '开始').length, 3);
  assert.equal(f.git('show', 'main:allowed.txt'), '中断前未暂存的成果');
  assert.equal(f.git('log', '--format=%h', 'main', '--', 'progress.txt'), '');
});

test('公开入口替换方案后拒绝旧页，仅按限额执行第二版并发布校验过的完整提交', async (t) => {
  const f = await fixture(t);
  await f.publish('第一版', [item('old.txt')]);
  const old = await f.detail();
  assert.equal(old.task.proposalVersion, 1);
  assert.deepEqual(old.subtasks.map((s) => s.ownedPaths), [['old.txt']]);
  const work = [item('first.txt'), item('second.txt'), item('peer.txt', 'peer')];
  await f.publish('第二版', work);
  await f.approve(old, 409);
  const current = await f.detail();
  assert.equal(current.task.status, 'PENDING_APPROVAL');
  assert.equal(current.task.proposalVersion, 2);
  assert.equal(current.task.approvedProposalVersion, null);
  assert.equal(current.task.executionRunId, null);
  assert.deepEqual(current.subtasks.map((s) => [s.title, s.proposalVersion]), work.map((s) => [s.title, 2]));
  assert.deepEqual(f.dispatches(), []);
  await f.approve(current);

  const held = await until(async () => {
    const page = await f.detail();
    assert.equal(page.task.status, 'RUNNING', page.task.summaryReport);
    if (page.subtasks.some((s) => s.status === 'FAILED')) assert.fail(JSON.stringify(page.subtasks));
    return page.subtasks[2].status === 'DONE' && f.dispatches().some((e) => e.file === 'first.txt') ? page : undefined;
  }, '首项持有名额且独立工人已交付');
  assert.deepEqual(held.subtasks.map((s) => s.status), ['RUNNING', 'PENDING', 'DONE']);
  assert.equal(held.subtasks[1].worktreePath, null);
  assert.equal(f.git('rev-parse', 'main'), f.base);
  f.release();

  const { task, subtasks } = await f.settled();
  assert.equal(task.status, 'DONE', task.summaryReport);
  assert.equal(task.approvedProposalVersion, 2);
  assert.equal(task.approvalComment, '第二版');
  const events = f.dispatches();
  const shared = events.filter((e) => e.file !== 'peer.txt');
  assert.deepEqual(shared.map((e) => [e.file, e.event]), [
    ['first.txt', '开始'], ['first.txt', '提交'], ['second.txt', '开始'], ['second.txt', '提交'],
  ]);
  assert.deepEqual(events.filter((e) => e.file === 'peer.txt').map((e) => e.event), ['开始', '提交']);
  const verified = JSON.parse(readFileSync(f.candidate, 'utf8')) as Candidate;
  assert.match(verified.sha, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  assert.equal(verified.target, f.base);
  assert.notEqual(verified.sha, f.base);
  assert.ok(path.resolve(verified.cwd).startsWith(path.resolve(f.trees) + path.sep), verified.cwd);
  assert.equal(f.git('rev-parse', 'refs/heads/main'), verified.sha);
  assert.equal(task.mergeCommit, verified.sha);
  assert.deepEqual(f.git('ls-tree', '-r', '--name-only', 'main').split('\n'),
    ['first.txt', 'peer.txt', 'second.txt', 'verify.cjs']);
  for (const s of subtasks) {
    const [file] = s.ownedPaths;
    const commit = events.find((e) => e.file === file && e.event === '提交');
    assert.ok(commit, file);
    assert.equal(s.status, 'DONE');
    assert.equal(s.proposalVersion, 2);
    assert.equal(s.reviewedSha, commit.sha);
    f.git('merge-base', '--is-ancestor', commit.sha, verified.sha);
    assert.equal(f.git('show', 'main:' + file), '工人交付 ' + file);
  }
});

test('公开审批后工人自行提交越界文件，任务暂停且目标提交保持原值', async (t) => {
  const f = await fixture(t);
  await f.publish('限定交付范围', [item('outside.txt', 'shared', 'allowed.txt')]);
  await f.approve(await f.detail());
  const { task, subtasks } = await f.settled();
  assert.equal(task.status, 'PAUSED_ATTENTION', task.summaryReport);
  assert.equal(task.mergeCommit, null);
  assert.equal(subtasks.length, 1);
  assert.equal(subtasks[0].status, 'FAILED');
  assert.equal(subtasks[0].reviewedSha, null);
  assert.match(subtasks[0].errorMessage ?? '', /越界.*outside\.txt/);
  const events = f.dispatches();
  assert.deepEqual(events.map((e) => [e.file, e.event]), [['outside.txt', '开始'], ['outside.txt', '提交']]);
  assert.notEqual(events[1].sha, f.base);
  assert.equal(f.git('show', events[1].sha + ':outside.txt'), '工人交付 outside.txt');
  assert.equal(existsSync(f.candidate), false);
  assert.equal(f.git('rev-parse', 'refs/heads/main'), f.base);
  assert.equal(f.git('ls-tree', '-r', '--name-only', 'main', '--', 'outside.txt'), '');
});
