import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-hub-repo-store-'));
const previousDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = dataDir;
const { db, migrateRepoAndTaskBranchStore, RepoStoreError, store } = await import('../src/db.js');

after(async () => {
  db.close();
  if (previousDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = previousDataDir;
  await rm(dataDir, { recursive: true, force: true });
});

function expectRepoError(operation: () => unknown, statusCode: number, message: string): void {
  assert.throws(operation, (error) => {
    assert.ok(error instanceof RepoStoreError);
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.message, message);
    return true;
  });
}

test('旧任务表可重复迁移并保留已有数据', () => {
  const legacy = new DatabaseSync(':memory:');
  try {
    legacy.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL)');
    legacy.prepare('INSERT INTO tasks (id, title) VALUES (?, ?)').run('T-001', '旧任务');
    migrateRepoAndTaskBranchStore(legacy);
    assert.deepEqual({ ...legacy.prepare('SELECT * FROM tasks').get() }, {
      id: 'T-001', title: '旧任务', target_branch: null,
    });

    legacy.prepare('UPDATE tasks SET target_branch = ?').run('release/旧版本');
    migrateRepoAndTaskBranchStore(legacy);
    assert.deepEqual({ ...legacy.prepare('SELECT * FROM tasks').get() }, {
      id: 'T-001', title: '旧任务', target_branch: 'release/旧版本',
    });
  } finally {
    legacy.close();
  }
});

test('创建仓库校验必填项、保留原始模拟路径并归一化可选配置', () => {
  const input = {
    id: 'repo-create', name: ' 测试仓库 ', path: ' ./mock/../repo-create ', defaultBranch: '  ', verifyCommand: ' npm test ',
  };
  expectRepoError(() => store.createRepo({ ...input, name: ' ' }), 400, '请填写仓库名称和本地路径');
  expectRepoError(() => store.createRepo({ ...input, path: ' ' }), 400, '请填写仓库名称和本地路径');

  const repo = store.createRepo(input);
  assert.equal(repo.name, '测试仓库');
  assert.equal(repo.path, input.path);
  assert.equal(repo.defaultBranch, 'main');
  assert.equal(repo.verifyCommand, 'npm test');
  assert.deepEqual(store.getRepo(repo.id), repo);
  expectRepoError(() => store.createRepo({ ...input, id: 'repo-duplicate' }), 409, '该路径对应的受管仓库已存在');
});

test('更新仓库仅修改传入字段并校验名称和仓库存在性', () => {
  const repo = store.createRepo({ id: 'repo-update', name: '原仓库', path: 'mock/repo-update' });
  const updated = store.updateRepo(repo.id, { name: ' 新仓库 ', defaultBranch: ' release/next ', verifyCommand: ' npm run build ' });
  assert.deepEqual(updated, { ...repo, name: '新仓库', defaultBranch: 'release/next', verifyCommand: 'npm run build' });

  const reset = store.updateRepo(repo.id, { defaultBranch: '', verifyCommand: ' ' });
  assert.deepEqual(reset, { ...updated, defaultBranch: 'main', verifyCommand: '' });
  expectRepoError(() => store.updateRepo(repo.id, { name: ' ' }), 400, '仓库名称不能为空');
  expectRepoError(() => store.updateRepo('repo-missing', { name: '新名称' }), 404, '找不到受管仓库');
  assert.deepEqual(store.getRepo(repo.id), reset);
});

test('删除仓库只允许无关联任务的仓库', () => {
  const empty = store.createRepo({ id: 'repo-empty', name: '空仓库', path: 'mock/repo-empty' });
  const occupied = store.createRepo({ id: 'repo-occupied', name: '有任务仓库', path: 'mock/repo-occupied' });
  const task = store.createTask({ repoId: occupied.id, title: '关联任务', requirement: '验证删除保护' });

  store.deleteRepo(empty.id);
  assert.equal(store.getRepo(empty.id), null);
  expectRepoError(() => store.deleteRepo(empty.id), 404, '找不到受管仓库');
  expectRepoError(() => store.deleteRepo(occupied.id), 409, '该仓库下仍有关联任务，无法删除');
  assert.deepEqual(store.getRepo(occupied.id), occupied);
  assert.deepEqual(store.getTask(task.id), task);
});

test('创建任务持久化显式目标分支，未指定和留空时保存空值', () => {
  const repo = store.createRepo({ id: 'repo-branch', name: '分支仓库', path: 'mock/repo-branch', defaultBranch: 'develop' });
  const input = { repoId: repo.id, title: '分支任务', requirement: '验证目标分支持久化' };
  const explicit = store.createTask({ ...input, targetBranch: ' release/v2 ' });
  assert.equal(explicit.targetBranch, 'release/v2');
  assert.equal(store.getTask(explicit.id)?.targetBranch, 'release/v2');

  for (const task of [
    store.createTask(input),
    store.createTask({ ...input, targetBranch: '  ' }),
    store.createTask({ ...input, targetBranch: null }),
  ]) {
    assert.equal(task.targetBranch, null);
    assert.equal(store.getTask(task.id)?.targetBranch, null);
  }
  assert.equal(store.listTasks(repo.id).find((task) => task.id === explicit.id)?.targetBranch, 'release/v2');
  expectRepoError(() => store.createTask({ ...input, repoId: 'repo-missing' }), 404, '找不到目标仓库');
});
