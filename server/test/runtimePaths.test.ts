import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { displayManagedPath, HUB_ROOT, resolveRuntimeDir } from '../src/runtimePaths.js';

test('启动位置变化时，运行目录仍以项目为基准并向外显示相对路径', () => {
  const cwd = process.cwd();
  const previousData = process.env.AGENT_HUB_DATA_DIR;
  const previousTrees = process.env.AGENT_HUB_WORKTREES_DIR;
  try {
    process.chdir(os.tmpdir());
    delete process.env.AGENT_HUB_DATA_DIR;
    delete process.env.AGENT_HUB_WORKTREES_DIR;
    assert.equal(resolveRuntimeDir('data'), path.join(HUB_ROOT, 'data'));
    assert.equal(resolveRuntimeDir('worktrees'), path.join(HUB_ROOT, 'worktrees'));

    process.env.AGENT_HUB_DATA_DIR = 'runtime';
    process.env.AGENT_HUB_WORKTREES_DIR = path.join(HUB_ROOT, 'runtime', 'trees');
    assert.equal(resolveRuntimeDir('data'), path.join(HUB_ROOT, 'runtime'));
    assert.equal(displayManagedPath(path.join(HUB_ROOT, 'runtime', 'attachments', '附件')), 'data/attachments/附件');
    assert.equal(displayManagedPath(path.join(HUB_ROOT, 'runtime', 'trees', 'T-001', '子任务')), 'worktrees/T-001/子任务');
    const other = path.join(HUB_ROOT, 'runtime-other', '附件');
    assert.equal(displayManagedPath(other), other);
  } finally {
    process.chdir(cwd);
    if (previousData === undefined) delete process.env.AGENT_HUB_DATA_DIR;
    else process.env.AGENT_HUB_DATA_DIR = previousData;
    if (previousTrees === undefined) delete process.env.AGENT_HUB_WORKTREES_DIR;
    else process.env.AGENT_HUB_WORKTREES_DIR = previousTrees;
  }
});

test('旧工作树记录可用于本机恢复，详情与总览均显示相对路径', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hub-path-api-'));
  const previousData = process.env.AGENT_HUB_DATA_DIR;
  const previousTrees = process.env.AGENT_HUB_WORKTREES_DIR;
  process.env.AGENT_HUB_DATA_DIR = path.join(root, 'store');
  process.env.AGENT_HUB_WORKTREES_DIR = path.join(root, 'trees');
  const app = Fastify();
  const { store, db } = await import('../src/db.js');
  try {
    const { registerApplication } = await import('../src/application.js');
    await app.register(registerApplication, { port: 0 });
    const worker = store.upsertWorker({
      id: 'helper', name: '测试实例', engine: 'custom', commandPath: process.execPath,
      permission: 'read-only', maxConcurrency: 1, model: '', extraArgs: [], envVars: {}, systemPrompt: '',
    });
    const task = store.createTask({ repoId: 'repo-agent-hub', title: '工作树显示测试', requirement: '' });
    const [subtask] = store.replaceSubtasks(task.id, [{ title: '审查', prompt: '检查', workerId: worker.id }]);
    const site = path.join(root, 'trees', task.id, subtask.id);
    store.updateSubtask(subtask.id, { worktreePath: site });
    const detail = await app.inject({ url: '/api/tasks/' + task.id });
    const overview = await app.inject({ url: '/api/overview' });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(overview.statusCode, 200, overview.body);
    const expected = 'worktrees/' + task.id + '/' + subtask.id;
    assert.equal(detail.json().subtasks[0].worktreePath, expected);
    assert.equal(overview.json().tasks[0].subtasks[0].worktreePath, expected);
    assert.equal(store.getSubtask(subtask.id)?.worktreePath, site);
    store.updateSubtask(subtask.id, { worktreePath: path.join(root, '未受管目录') });
    assert.equal((await app.inject({ url: '/api/tasks/' + task.id })).json().subtasks[0].worktreePath, null);
  } finally {
    await app.close();
    db.close();
    if (previousData === undefined) delete process.env.AGENT_HUB_DATA_DIR;
    else process.env.AGENT_HUB_DATA_DIR = previousData;
    if (previousTrees === undefined) delete process.env.AGENT_HUB_WORKTREES_DIR;
    else process.env.AGENT_HUB_WORKTREES_DIR = previousTrees;
    rmSync(root, { recursive: true, force: true });
  }
});
