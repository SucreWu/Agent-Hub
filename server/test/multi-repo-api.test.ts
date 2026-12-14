import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Fastify from 'fastify';
import type { RepoInspectPayload, RepoRecord, TaskRecord } from '../src/types.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hub-multi-repo-'));
const worktreesRoot = path.join(root, 'trees');
const previousEnv = {
  AGENT_HUB_DATA_DIR: process.env.AGENT_HUB_DATA_DIR,
  AGENT_HUB_WORKTREES_DIR: process.env.AGENT_HUB_WORKTREES_DIR,
};
process.env.AGENT_HUB_DATA_DIR = path.join(root, 'data');
process.env.AGENT_HUB_WORKTREES_DIR = worktreesRoot;

const { db, migrateRepoAndTaskBranchStore, RepoStoreError, store } = await import('../src/db.js');
const { registerApplication } = await import('../src/application.js');
const { hubEvents, runApprovedTask } = await import('../src/orchestrator.js');
const app = Fastify({ logger: false });

before(async () => {
  await app.register(registerApplication, { port: 0 });
  await app.ready();
});

after(async () => {
  await app.close();
  // 编排结束后，监工队列会在下一轮事件循环检查任务状态。
  await nextTurn();
  db.close();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

function repository(parent: string, name: string): string {
  const cwd = path.join(parent, name);
  mkdirSync(cwd, { recursive: true });
  git(cwd, 'init', '-b', 'main');
  git(cwd, 'config', 'user.name', '集成测试');
  git(cwd, 'config', 'user.email', 'integration@example.invalid');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  git(cwd, 'commit', '--allow-empty', '-m', '初始化仓库');
  return cwd;
}

async function addRepo(repoPath: string, defaultBranch?: string): Promise<RepoRecord> {
  const res = await app.inject({
    method: 'POST', url: '/api/repos', payload: { name: path.basename(repoPath), path: repoPath, defaultBranch },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<RepoRecord>();
}

function createTask(repoId: string, options: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: { repoId, title: '分支任务', requirement: '验证目标分支', architectDriver: 'manual', ...options },
  });
}

test('旧任务重复迁移时保留原有数据和已设置的目标分支', (t) => {
  const legacy = new DatabaseSync(':memory:');
  t.after(() => legacy.close());
  legacy.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL)');
  legacy.prepare('INSERT INTO tasks VALUES (?, ?)').run('T-001', '旧任务');
  for (const target of [null, 'release/旧版本']) {
    if (target) legacy.prepare('UPDATE tasks SET target_branch = ?').run(target);
    migrateRepoAndTaskBranchStore(legacy);
    assert.deepEqual({ ...legacy.prepare('SELECT * FROM tasks').get() }, {
      id: 'T-001', title: '旧任务', target_branch: target,
    });
  }
});

test('直接写入保留原路径，分支仅在接口建单时填入仓库默认值', () => {
  const input = { id: 'repo-store', name: ' 仓库 ', path: ' ./mock/../仓库 ', defaultBranch: '  ', verifyCommand: ' npm test ' };
  for (const field of ['name', 'path']) {
    assert.throws(() => store.createRepo({ ...input, [field]: ' ' }), new RepoStoreError('请填写仓库名称和本地路径', 400));
  }
  const repo = store.createRepo(input);
  assert.deepEqual(store.getRepo(repo.id), { ...input, name: '仓库', defaultBranch: 'main', verifyCommand: 'npm test', createdAt: repo.createdAt });
  const task = { repoId: repo.id, title: '分支任务', requirement: '保留空值' };
  const branches = [[undefined, null], [null, null], ['  ', null], [' release/v2 ', 'release/v2']] as const;
  for (const [targetBranch, expected] of branches) {
    const row = store.createTask({ ...task, targetBranch });
    assert.equal(row.targetBranch, expected);
    assert.equal(store.getTask(row.id)?.targetBranch, expected);
  }
  assert.equal(store.listTasks(repo.id).filter((row) => row.targetBranch === 'release/v2').length, 1);
  assert.throws(() => store.createTask({ ...task, repoId: '缺失' }), new RepoStoreError('找不到目标仓库', 404));
});

test('详情和总览隐藏绝对路径，保留工作树在本机恢复所需的原始路径', async () => {
  const worker = store.upsertWorker(codexTestWorker('path-reader', 'read-only'));
  const task = store.createTask({ repoId: 'repo-agent-hub', title: '工作树显示', requirement: '' });
  const [item] = store.replaceSubtasks(task.id, [{ title: '审查', prompt: '检查', workerId: worker.id }]);
  const site = path.join(worktreesRoot, task.id, item.id);
  for (const [worktreePath, expected] of [[site, `worktrees/${task.id}/${item.id}`], [path.join(root, '未受管目录'), null]] as const) {
    store.updateSubtask(item.id, { worktreePath });
    const detail = await app.inject('/api/tasks/' + task.id);
    const overview = await app.inject('/api/overview?repoId=' + task.repoId);
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(overview.statusCode, 200, overview.body);
    assert.equal(detail.json().subtasks[0].worktreePath, expected);
    assert.equal(overview.json().tasks.find((row: TaskRecord) => row.id === task.id).subtasks[0].worktreePath, expected);
    assert.equal(store.getSubtask(item.id)?.worktreePath, worktreePath);
  }
});

test('探测单仓和父目录，按归一化路径标记已添加仓库，并限制同源访问', async () => {
  const parent = path.join(root, 'inspect');
  const first = repository(parent, 'first');
  const second = repository(parent, 'second');
  mkdirSync(path.join(parent, '普通目录'));

  const firstName = process.platform === 'win32' ? 'FIRST' : 'first';
  await addRepo(`${parent}${path.sep}.${path.sep}${firstName}`);
  const headers = { host: 'localhost:3010', origin: 'http://localhost:3010', 'idempotency-key': 'inspect-first' };
  const single = await app.inject({ method: 'POST', url: '/api/repos/inspect', payload: { path: first }, headers });
  assert.equal(single.statusCode, 200, single.body);
  assert.deepEqual(single.json<RepoInspectPayload>(), {
    path: first, mode: 'single', isGitRepo: true,
    repos: [{
      name: 'first', path: first, alreadyAdded: true, currentBranch: 'main',
      branches: ['main'], suggestedDefaultBranch: 'main',
    }],
  });
  const crossOrigin = await app.inject({
    method: 'POST', url: '/api/repos/inspect', payload: { path: first },
    headers: { ...headers, origin: 'https://example.invalid' },
  });
  assert.equal(crossOrigin.statusCode, 403);

  const multi = await app.inject({ method: 'POST', url: '/api/repos/inspect', payload: { path: parent } });
  assert.equal(multi.statusCode, 200, multi.body);
  const result = multi.json<RepoInspectPayload>();
  assert.equal(result.mode, 'multi');
  assert.equal(result.isGitRepo, false);
  assert.deepEqual(result.repos.map(({ path: repoPath, alreadyAdded }) => [repoPath, alreadyAdded]), [
    [first, true], [second, false],
  ]);

  for (const invalidPath of ['', 42, path.join(parent, 'missing')]) {
    const failure = await app.inject({ method: 'POST', url: '/api/repos/inspect', payload: { path: invalidPath } });
    assert.equal(failure.statusCode, 400, failure.body);
    assert.equal(typeof failure.json().error, 'string');
  }
});

test('并发添加多仓，更新和删除受管仓库，成功变更广播且幂等回放只生效一次', async (t) => {
  const events: Array<{ type: string; payload: RepoRecord[] }> = [];
  const listener = (event: (typeof events)[number]) => {
    if (event.type === 'repos_updated') events.push(event);
  };
  hubEvents.on('event', listener);
  t.after(() => hubEvents.off('event', listener));

  const firstPath = path.join(root, 'managed-first');
  const secondPath = path.join(root, 'managed-second');
  mkdirSync(firstPath, { recursive: true });
  mkdirSync(secondPath, { recursive: true });
  const [first, second] = await Promise.all([addRepo(firstPath, ''), addRepo(secondPath)]);
  assert.notEqual(first.id, second.id);
  assert.equal(first.defaultBranch, 'main');
  assert.equal(second.defaultBranch, 'main');

  const duplicate = await app.inject({
    method: 'POST', url: '/api/repos', payload: { name: '重复仓库', path: firstPath },
  });
  assert.equal(duplicate.statusCode, 409, duplicate.body);
  assert.deepEqual(duplicate.json(), { error: '该路径对应的受管仓库已存在' });
  const invalidCreate = await app.inject({
    method: 'POST', url: '/api/repos', payload: { name: '仓库', path: firstPath, defaultBranch: 'bad..branch' },
  });
  assert.equal(invalidCreate.statusCode, 400, invalidCreate.body);

  const url = `/api/repos/${first.id}`;
  const change = {
    method: 'PATCH' as const, url, headers: { 'idempotency-key': 'change-default-branch' },
    payload: { name: '新名称', defaultBranch: ' release/v2 ', verifyCommand: ' npm test ' },
  };
  const updated = await app.inject(change);
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(updated.json(), { ...first, name: '新名称', defaultBranch: 'release/v2', verifyCommand: 'npm test' });
  const replay = await app.inject(change);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.json(), updated.json());
  assert.deepEqual(events.at(-1)?.payload.find((repo) => repo.id === first.id), updated.json());
  for (const payload of [[], { name: 42 }, { name: ' ' }, { defaultBranch: 'bad..branch' }, { verifyCommand: null }, { path: secondPath }]) {
    const response = await app.inject({ method: 'PATCH', url, payload });
    assert.equal(response.statusCode, 400, response.body);
  }

  const task = await createTask(first.id);
  assert.equal(task.statusCode, 200, task.body);
  assert.equal(task.json<TaskRecord>().targetBranch, 'release/v2');
  const occupied = await app.inject({ method: 'DELETE', url });
  assert.equal(occupied.statusCode, 409, occupied.body);
  assert.deepEqual(occupied.json(), { error: '该仓库下仍有关联任务，无法删除' });
  assert.deepEqual(store.getRepo(first.id), updated.json());
  assert.deepEqual(store.getTask(task.json().id), task.json());
  const reset = await app.inject({ method: 'PATCH', url, payload: { defaultBranch: '', verifyCommand: ' ' } });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.deepEqual(reset.json(), { ...updated.json(), defaultBranch: 'main', verifyCommand: '' });
  assert.deepEqual(store.getRepo(first.id), reset.json());
  const removed = await app.inject({ method: 'DELETE', url: `/api/repos/${second.id}` });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(removed.json(), { ok: true });
  const missing = await app.inject({ method: 'DELETE', url: `/api/repos/${second.id}` });
  assert.equal(missing.statusCode, 404, missing.body);
  assert.deepEqual(missing.json(), { error: '找不到受管仓库' });
  assert.equal(store.getRepo(second.id), null);
  const missingUpdate = await app.inject({ method: 'PATCH', url: `/api/repos/${second.id}`, payload: { name: '新名称' } });
  assert.equal(missingUpdate.statusCode, 404, missingUpdate.body);
  assert.equal(events.length, 5);
  assert.deepEqual(events.at(-1)?.payload, (await app.inject('/api/repos')).json());
  assert.ok(events.at(-1)?.payload.some((repo) => repo.id === first.id && repo.defaultBranch === 'main'));
  assert.ok(!events.at(-1)?.payload.some((repo) => repo.id === second.id));
});

test('分支接口列出真实本地分支，过滤编排临时分支', async () => {
  const cwd = repository(root, 'branch-list');
  for (const name of ['develop', 'release/v2', 'agent-run/test/integration', 'agent-candidate/test']) {
    git(cwd, 'branch', name);
  }
  git(cwd, 'switch', 'develop');
  const repo = await addRepo(cwd, 'release/v2');
  const result = await app.inject(`/api/repos/${repo.id}/branches`);
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), {
    repoId: repo.id, defaultBranch: 'release/v2', isGitRepo: true,
    currentBranch: 'develop', branches: ['develop', 'main', 'release/v2'],
  });
  const missing = await app.inject('/api/repos/missing/branches');
  assert.equal(missing.statusCode, 404, missing.body);
  assert.deepEqual(missing.json(), { error: '找不到受管仓库' });
});

test('任务保存默认或显式目标分支，创建新分支时使用仓库默认基线且不切换主工作区', async () => {
  const cwd = repository(root, 'task-branches');
  const main = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'switch', '-c', 'develop');
  git(cwd, 'commit', '--allow-empty', '-m', '默认分支独有提交');
  const develop = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'switch', 'main');
  const repo = await addRepo(cwd, 'develop');
  const mainFallbackPath = repository(root, 'main-fallback');
  const mainRepo = await addRepo(mainFallbackPath, '');

  const cases = [
    { repoId: repo.id, options: {}, target: 'develop' },
    { repoId: mainRepo.id, options: { targetBranch: '  ' }, target: 'main' },
    { repoId: repo.id, options: { targetBranch: ' main ', createBranchIfMissing: false }, target: 'main' },
    { repoId: repo.id, options: { targetBranch: ' feature/local ' }, target: 'feature/local' },
    { repoId: mainRepo.id, options: { targetBranch: 'feature/mock', createBranchIfMissing: true }, target: 'feature/mock' },
  ];
  for (const { repoId, options, target } of cases) {
    const response = await createTask(repoId, options);
    assert.equal(response.statusCode, 200, response.body);
    const task = response.json<TaskRecord>();
    assert.equal(task.targetBranch, target);
    assert.equal(store.getTask(task.id)?.targetBranch, target);
  }
  assert.equal(git(cwd, 'rev-parse', 'feature/local'), develop);
  assert.equal(git(cwd, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), main);
  assert.equal(git(cwd, 'status', '--porcelain'), '');

  const plainPath = path.join(root, 'not-git');
  mkdirSync(plainPath);
  const plainRepo = await addRepo(plainPath);
  const invalid = await createTask(plainRepo.id, { targetBranch: 'feature/local', createBranchIfMissing: true });
  assert.equal(invalid.statusCode, 400, invalid.body);

  for (const targetBranch of ['bad..branch', 'agent-run/x/integration', 42]) {
    const response = await createTask(repo.id, { targetBranch });
    assert.equal(response.statusCode, 400, response.body);
  }
  const absent = await createTask(repo.id, { targetBranch: 'feature/disabled', createBranchIfMissing: false });
  assert.equal(absent.statusCode, 400, absent.body);
  assert.deepEqual(absent.json(), { error: '目标分支 feature/disabled 不存在' });
  assert.equal(git(cwd, 'branch', '--list', 'feature/disabled'), '');
  const missing = await createTask('missing');
  assert.equal(missing.statusCode, 400, missing.body);
  assert.match(missing.json().error, /repoId/);
});

test('自定义分支收到交付，主工作区始终留在原主分支，删除任务回收集成分支', async () => {
  const cwd = repository(root, 'orchestrate');
  const main = git(cwd, 'rev-parse', 'HEAD');
  const target = 'release/custom';
  const targetTree = path.join(root, 'orchestrate-target');
  git(cwd, 'worktree', 'add', '-b', target, targetTree, main);
  writeFileSync(path.join(targetTree, 'target.txt'), '目标分支专用文件', 'utf8');
  git(targetTree, 'add', 'target.txt');
  git(targetTree, 'commit', '-m', '目标分支独有提交');
  const targetBase = git(targetTree, 'rev-parse', 'HEAD');
  git(cwd, 'worktree', 'remove', '--', targetTree);
  const assertMainUnchanged = () => {
    assert.equal(git(cwd, 'branch', '--show-current'), 'main');
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), main);
    assert.equal(git(cwd, 'status', '--porcelain'), '');
  };
  assertMainUnchanged();
  const repo = await addRepo(cwd);
  const response = await createTask(repo.id, { targetBranch: target });
  assert.equal(response.statusCode, 200, response.body);
  const task = response.json<TaskRecord>();

  const workerId = 'multi-repo-worker';
  const workerScript = path.join(root, 'multi-repo-worker.cjs');
  const snapshot = path.join(root, 'worker-snapshot.json');
  writeFileSync(workerScript, `
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.argv[2], JSON.stringify({
  cwd: process.cwd(), head: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'),
}));
fs.copyFileSync('target.txt', 'delivered.txt');
process.stdout.write('已交付');
`, 'utf8');
  store.upsertWorker({
    ...codexTestWorker(workerId), engine: 'custom', permission: 'workspace-write',
    status: 'AVAILABLE', commandPath: process.execPath, extraArgs: [workerScript, snapshot],
  });
  const proposal = store.publishProposal(task.id, {
    expectedStatus: task.status, expectedVersion: task.proposalVersion, proposalMarkdown: '迁移目标分支专用文件',
    subtasks: [{ title: '交付文件', prompt: '提交约定文件', wave: 1, workerId, ownedPaths: ['delivered.txt'], maxRetries: 0 }],
  });
  await runApprovedTask(store.approveProposal(task.id, proposal.task.proposalVersion));

  const finished = store.getTask(task.id)!;
  assert.equal(finished.status, 'DONE', finished.summaryReport);
  assert.equal(finished.mergeCommit, git(cwd, 'rev-parse', target));
  assert.match(finished.summaryReport, /目标基线：`release\/custom`/);
  assertMainUnchanged();
  assert.equal(git(cwd, 'show', `${target}:delivered.txt`), '目标分支专用文件');

  const integration = finished.integrationBranch!;
  const prefix = integration.slice(0, -'/integration'.length);
  assert.match(integration, new RegExp(`^agent-run/[0-9a-f]{20}/${task.id}/${finished.executionRunId}/integration$`));
  assert.equal(git(cwd, 'rev-parse', `${integration}^1`), targetBase);
  const [subtask] = store.listSubtasks(task.id);
  const run = JSON.parse(readFileSync(snapshot, 'utf8')) as { cwd: string; head: string; branch: string };
  assert.equal(run.head, targetBase);
  assert.equal(run.branch, `${prefix}/workers/${subtask.executionId}`);
  assert.equal(path.relative(worktreesRoot, run.cwd), path.join(...prefix.split('/').slice(1), 'workers', subtask.executionId!));
  assert.equal(subtask.worktreePath, null);
  assert.equal(existsSync(run.cwd), false);
  assert.equal(git(cwd, 'branch', '--list', run.branch, 'agent-candidate/*'), '');
  assert.equal(git(cwd, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length, 1);

  const deleted = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}` });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(git(cwd, 'branch', '--list', integration), '');
  assert.equal(git(cwd, 'rev-parse', target), finished.mergeCommit);
  assertMainUnchanged();
});
