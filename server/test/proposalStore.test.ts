import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import type { ProposalSubtaskInput } from '../src/types.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'agent-hub-proposal-'));
const worktreesDir = path.join(root, 'worktrees');
const previousDataDir = process.env.AGENT_HUB_DATA_DIR;
const previousWorktreesDir = process.env.AGENT_HUB_WORKTREES_DIR;
process.env.AGENT_HUB_DATA_DIR = root;
process.env.AGENT_HUB_WORKTREES_DIR = worktreesDir;

// 直接创建发布契约引入前的表，保留真实旧数据和主外键关系。
const legacy = new DatabaseSync(path.join(root, 'agent-hub.db'), { enableForeignKeyConstraints: false });
legacy.exec(`
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id), title TEXT NOT NULL,
    requirement TEXT NOT NULL, architect_driver TEXT NOT NULL DEFAULT 'antigravity',
    status TEXT NOT NULL DEFAULT 'NEW', proposal_markdown TEXT NOT NULL DEFAULT '',
    proposal_version INTEGER NOT NULL DEFAULT 0, approval_comment TEXT NOT NULL DEFAULT '',
    integration_branch TEXT, merge_commit TEXT, conflict_info TEXT, summary_report TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE subtasks (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    wave INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, prompt TEXT NOT NULL, worker_id TEXT NOT NULL,
    owned_paths TEXT NOT NULL DEFAULT '[]', worktree_path TEXT, branch_name TEXT, session_id TEXT,
    reassigned_from TEXT, reassigned_at TEXT, status TEXT NOT NULL DEFAULT 'PENDING',
    retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2,
    last_output TEXT NOT NULL DEFAULT '', diff_text TEXT NOT NULL DEFAULT '', error_message TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
`);
const legacyTask = legacy.prepare(`
  INSERT INTO tasks (id, repo_id, title, requirement, status, proposal_markdown, proposal_version,
                     merge_commit, summary_report, created_at, updated_at)
  VALUES (?, 'repo-agent-hub', '旧任务', '旧需求', ?, '历史正文', 4, ?, '历史报告', '旧时间', '旧时间')
`);
const legacySubtask = legacy.prepare(`
  INSERT INTO subtasks (id, task_id, title, prompt, worker_id, status, worktree_path,
                        branch_name, created_at, updated_at)
  VALUES (?, ?, '旧明细', '旧指令', 'codex-main', ?, '旧工作树', '旧分支', '旧时间', '旧时间')
`);
const legacyMerge = 'a'.repeat(40);
legacyTask.run('T-999', 'DONE', legacyMerge);
legacySubtask.run('T-999-S1', 'T-999', 'DONE');
legacyTask.run('T-1000', 'RUNNING', null);
legacySubtask.run('T-1000-S1', 'T-1000', 'RUNNING');
legacy.close();

const { db, store, migrateProposalStore, WORKTREES_DIR } = await import('../src/db.js');
store.upsertWorker(codexTestWorker());
store.upsertWorker(codexTestWorker('codex-reviewer', 'read-only'));
store.upsertWorker({ ...store.getWorker('codex-main')!, id: 'kimi-coder', engine: 'kimi', commandPath: process.execPath });

after(async () => {
  db.close();
  if (previousDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = previousDataDir;
  if (previousWorktreesDir === undefined) delete process.env.AGENT_HUB_WORKTREES_DIR;
  else process.env.AGENT_HUB_WORKTREES_DIR = previousWorktreesDir;
  await rm(root, { recursive: true, force: true });
});

const first: ProposalSubtaskInput = { title: '第一项', prompt: '检查接口', workerId: 'codex-main' };
const second: ProposalSubtaskInput = {
  title: '第二项', prompt: '检查回归', workerId: 'kimi-coder', wave: 2,
  maxRetries: 0, ownedPaths: ['server/test'],
};

function newTask() {
  return store.createTask({ repoId: 'repo-agent-hub', title: '方案存储测试', requirement: '校验存储契约' });
}

function pendingProposal(subtasks = [first, second]) {
  const initial = newTask();
  store.updateTask(initial.id, { status: 'PLANNING' });
  return store.publishProposal(initial.id, {
    expectedVersion: initial.proposalVersion, expectedStatus: 'PLANNING',
    proposalMarkdown: '发布的方案', subtasks,
  });
}

function snapshot(id: string) {
  return {
    task: store.getTask(id),
    subtasks: store.listSubtasks(id),
    sessions: db.prepare('SELECT * FROM supervisor_cli_sessions WHERE task_id = ? ORDER BY rowid').all(id),
  };
}

function withSecondInsertFault(operation: () => void) {
  db.exec(`
    CREATE TEMP TRIGGER fail_second_subtask BEFORE INSERT ON subtasks
    WHEN (SELECT count(*) FROM subtasks WHERE task_id = NEW.task_id) = 1
    BEGIN SELECT RAISE(ABORT, '模拟第二条明细写入失败'); END;
  `);
  try {
    assert.throws(operation, /模拟第二条明细写入失败/);
  } finally {
    db.exec('DROP TRIGGER fail_second_subtask');
  }
}

test('旧库按最大数值任务号初始化，删除最高号并重跑迁移仍不重用', () => {
  assert.equal(WORKTREES_DIR, worktreesDir);
  const task = newTask();
  assert.equal(task.id, 'T-1001');
  assert.ok(store.deleteTask(task.id));
  migrateProposalStore();
  assert.equal(newTask().id, 'T-1002');
});

test('迁移保留历史完结依据，暂停无法证明版本和基线的旧执行，重复运行结果稳定', () => {
  const done = snapshot('T-999');
  assert.equal(done.task?.status, 'DONE');
  assert.equal(done.task.mergeCommit, legacyMerge);
  assert.equal(done.task.summaryReport, '历史报告');
  assert.equal(done.subtasks[0].status, 'DONE');
  const running = snapshot('T-1000');
  assert.equal(running.task?.status, 'PAUSED_ATTENTION');
  assert.equal(running.task.approvedProposalVersion, null);
  assert.equal(running.task.executionRunId, null);
  assert.equal(running.subtasks[0].baseSha, null);
  assert.equal(running.subtasks[0].reviewedSha, null);
  migrateProposalStore();
  migrateProposalStore();
  assert.deepEqual(snapshot('T-999'), done);
  assert.deepEqual(snapshot('T-1000'), running);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('发布时第二条明细插入故障会回滚正文、版本、明细、执行记录和关联会话', () => {
  const { task, subtasks } = pendingProposal();
  store.upsertSupervisorCliSession(task.id, first.workerId, subtasks[0].id, '原子任务会话');
  store.updateTask(task.id, { integrationBranch: '旧集成分支', mergeCommit: legacyMerge });
  const before = snapshot(task.id);
  withSecondInsertFault(() => store.publishProposal(task.id, {
    expectedVersion: task.proposalVersion, expectedStatus: 'PENDING_APPROVAL',
    proposalMarkdown: '新版正文', subtasks: [second, first],
  }));
  assert.deepEqual(snapshot(task.id), before);
});

test('发布逐项校验，拒绝非法正文、清单、字段、工人和路径，原方案保持完整', () => {
  const { task, subtasks } = pendingProposal();
  store.upsertSupervisorCliSession(task.id, first.workerId, subtasks[0].id, '校验前会话');
  const before = snapshot(task.id);
  const input = {
    expectedVersion: task.proposalVersion, expectedStatus: 'PENDING_APPROVAL' as const,
    proposalMarkdown: '新正文', subtasks: [first, second],
  };
  const invalidItems = [
    { title: ' ' }, { prompt: '\n' }, { workerId: '未登记工人' },
    { wave: 0 }, { wave: 1.25 }, { maxRetries: -1 }, { maxRetries: 1.25 },
    { ownedPaths: 'server/test' }, { ownedPaths: [''] }, { ownedPaths: ['server/../../越界'] },
    { ownedPaths: ['..\\越界'] }, { ownedPaths: ['/绝对路径'] },
    { ownedPaths: ['C:\\绝对路径'] }, { ownedPaths: ['\\\\共享\\目录'] },
  ];
  for (const invalid of [
    { proposalMarkdown: ' \n' }, { subtasks: [] },
    ...invalidItems.map((patch) => ({ subtasks: [first, { ...second, ...patch }] })),
  ]) {
    const candidate = { ...input, ...invalid } as typeof input;
    assert.throws(() => store.publishProposal(task.id, candidate), { statusCode: 400 }, JSON.stringify(invalid));
    assert.deepEqual(snapshot(task.id), before);
  }
});

test('版本和状态过期时拒绝写入，待审改派推进整版并保留可选字段默认值', () => {
  const { task, subtasks } = pendingProposal();
  assert.equal(task.status, 'PENDING_APPROVAL');
  assert.deepEqual(subtasks.map((item) => [item.wave, item.maxRetries, item.ownedPaths]), [
    [1, 2, []], [2, 0, ['server/test']],
  ]);
  assert.ok(subtasks.every((item) => item.proposalVersion === task.proposalVersion));
  const before = snapshot(task.id);
  const input = { proposalMarkdown: '新正文', subtasks: [first] };
  assert.throws(() => store.publishProposal(task.id, {
    ...input, expectedVersion: task.proposalVersion - 1, expectedStatus: task.status,
  }), { statusCode: 409 });
  assert.throws(() => store.publishProposal(task.id, {
    ...input, expectedVersion: task.proposalVersion, expectedStatus: 'PLANNING',
  }), { statusCode: 409 });
  assert.deepEqual(snapshot(task.id), before);
  const reassigned = store.reassignPendingSubtask(task.id, task.proposalVersion, subtasks[0].id, second.workerId);
  assert.ok(reassigned.proposalVersion > task.proposalVersion);
  const updated = store.listSubtasks(task.id);
  assert.ok(updated.every((item) => item.proposalVersion === reassigned.proposalVersion));
  assert.equal(updated.find((item) => item.id === subtasks[0].id)?.workerId, second.workerId);
  assert.equal(updated.find((item) => item.id === subtasks[1].id)?.prompt, second.prompt);
  assert.throws(() => store.approveProposal(task.id, task.proposalVersion), { statusCode: 409 });
  assert.throws(() => store.rejectProposal(task.id, task.proposalVersion, '过期意见'), { statusCode: 409 });
  const rejected = store.rejectProposal(task.id, reassigned.proposalVersion, '补充验证');
  assert.equal(rejected.approvalComment, '补充验证');
  assert.equal(rejected.executionRunId, null);
  assert.throws(() => store.approveProposal(task.id, reassigned.proposalVersion), { statusCode: 409 });
});

async function raceApprovals(taskId: string, expectedVersion: number) {
  // 两个线程分别打开数据库，同时提交同一版本的批准请求。
  const script = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { tsImport } = require('tsx/esm/api');
    tsImport(workerData.url, workerData.url).then(({ db, store }) => {
      parentPort.once('message', () => {
        try {
          const approved = store.approveProposal(workerData.taskId, workerData.expectedVersion);
          parentPort.postMessage({ approved });
        } catch (error) {
          parentPort.postMessage({ error: error.message, statusCode: error.statusCode });
        } finally {
          db.close();
          parentPort.close();
        }
      });
      parentPort.postMessage('就绪');
    });
  `;
  const workers = Array.from({ length: 2 }, () => new Worker(script, {
    eval: true,
    workerData: { taskId, expectedVersion, url: new URL('../src/db.ts', import.meta.url).href },
  }));
  try {
    const ready = await Promise.all(workers.map((worker) => once(worker, 'message')));
    assert.deepEqual(ready, [['就绪'], ['就绪']]);
    const outcomes = Promise.all(workers.map((worker) => once(worker, 'message')));
    for (const worker of workers) worker.postMessage('批准');
    return (await outcomes).map(([reply]) => reply);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

test('两个独立 SQLite 连接同时批准同一版本，只产生一个 RUNNING 轮次', { timeout: 30_000 }, async () => {
  const { task } = pendingProposal();
  const outcomes = await raceApprovals(task.id, task.proposalVersion);
  const winners = outcomes.filter((outcome) => outcome.approved);
  assert.equal(winners.length, 1, JSON.stringify(outcomes));
  assert.deepEqual(outcomes.filter((outcome) => !outcome.approved).map((outcome) => outcome.statusCode), [409]);
  const running = store.getTask(task.id)!;
  assert.equal(running.status, 'RUNNING');
  assert.equal(running.approvedProposalVersion, task.proposalVersion);
  assert.ok(running.executionRunId);
  assert.equal(winners[0].approved.executionRunId, running.executionRunId);
  const plan = store.getExecutionPlan(task.id, task.proposalVersion, running.executionRunId);
  assert.equal(plan.subtasks.length, 2);
  assert.ok(plan.subtasks.every((item) => item.executionId && item.proposalVersion === running.approvedProposalVersion));
  assert.notEqual(plan.subtasks[0].executionId, plan.subtasks[1].executionId);
  migrateProposalStore();
  assert.deepEqual(store.getExecutionPlan(task.id, task.proposalVersion, running.executionRunId), plan);
});

test('批准和派发均拒绝空清单及混版清单', () => {
  for (const operation of ['批准', '派发']) {
    for (const damage of ['空清单', '混版清单']) {
      const { task, subtasks } = pendingProposal();
      const approved = operation === '派发' ? store.approveProposal(task.id, task.proposalVersion) : null;
      if (damage === '空清单') db.prepare('DELETE FROM subtasks WHERE task_id = ?').run(task.id);
      else db.prepare('UPDATE subtasks SET proposal_version = ? WHERE id = ?').run(task.proposalVersion - 1, subtasks[1].id);
      const before = snapshot(task.id);
      const submit = approved
        ? () => store.getExecutionPlan(task.id, task.proposalVersion, approved.executionRunId!)
        : () => store.approveProposal(task.id, task.proposalVersion);
      assert.throws(submit, { statusCode: 409 }, `${operation}必须拒绝${damage}`);
      assert.deepEqual(snapshot(task.id), before);
    }
  }
});

test('存储层拒绝把未给出 PASS 的只读节点或空交付开发节点登记为完成', () => {
  const { task } = pendingProposal([first, second]);
  const running = store.approveProposal(task.id, task.proposalVersion);
  for (const item of store.listSubtasks(task.id)) {
    const expected = { expectedVersion: task.proposalVersion, executionRunId: running.executionRunId!, executionId: item.executionId! };
    const sha = 'a'.repeat(40);
    store.bindSubtaskExecution(item.id, expected, {
      worktreePath: path.join(worktreesDir, item.id), branchName: item.id, baseSha: sha,
    });
    assert.throws(() => store.recordSubtaskReview(item.id, expected, sha, ''), { statusCode: 409 });
    assert.equal(store.getSubtask(item.id)?.status, 'RUNNING');
  }
});

test('子任务基线与审查结果保存完整 SHA，返工更换现场后旧标识失效', () => {
  const { task, subtasks: [subtask] } = pendingProposal([{ ...first, ownedPaths: ['server/src'] }]);
  const running = store.approveProposal(task.id, task.proposalVersion);
  const expected = {
    expectedVersion: task.proposalVersion, executionRunId: running.executionRunId!,
    executionId: store.getSubtask(subtask.id)!.executionId!,
  };
  const base = {
    worktreePath: path.join(worktreesDir, '第一次执行'), branchName: '第一次分支', baseSha: 'b'.repeat(40),
  };
  assert.throws(() => store.bindSubtaskExecution(subtask.id, expected, { ...base, baseSha: '1234567' }), { statusCode: 400 });
  const bound = store.bindSubtaskExecution(subtask.id, expected, base);
  assert.equal(bound.baseSha, base.baseSha);
  assert.deepEqual(store.bindSubtaskExecution(subtask.id, expected, base), bound);
  assert.throws(() => store.bindSubtaskExecution(subtask.id, expected, { ...base, baseSha: '1'.repeat(40) }), { statusCode: 409 });
  assert.throws(() => store.renewSubtaskExecution(subtask.id, expected), { statusCode: 409 });
  assert.throws(() => store.recordSubtaskReview(subtask.id, expected, 'abc', '差异'), { statusCode: 400 });
  const reviewedSha = 'c'.repeat(40);
  assert.throws(() => store.recordSubtaskReview(subtask.id, expected, 'c'.repeat(64), '差异'), { statusCode: 400 });
  store.recordSubtaskReview(subtask.id, expected, reviewedSha, '审查时的差异');
  assert.equal(store.getSubtask(subtask.id)?.reviewedSha, reviewedSha);
  assert.throws(() => store.updateSubtask(subtask.id, { branchName: '其他分支' }), { statusCode: 409 });
  assert.throws(() => store.updateSubtask(subtask.id, { diffText: '其他差异' }), { statusCode: 409 });
  const renewed = store.renewSubtaskExecution(subtask.id, expected);
  assert.ok(renewed.previous.subtasks.some((item) => item.worktreePath === base.worktreePath));
  assert.ok(renewed.subtask.executionId);
  assert.notEqual(renewed.subtask.executionId, expected.executionId);
  assert.equal(renewed.subtask.baseSha, null);
  assert.equal(renewed.subtask.reviewedSha, null);
  assert.equal(renewed.subtask.worktreePath, null);
  assert.equal(renewed.subtask.branchName, null);
  assert.throws(() => store.bindSubtaskExecution(subtask.id, expected, base), { statusCode: 409 });
  assert.throws(() => store.recordSubtaskReview(subtask.id, expected, reviewedSha, '过期审查'), { statusCode: 409 });
  const rebound = store.bindSubtaskExecution(subtask.id, { ...expected, executionId: renewed.subtask.executionId }, {
    worktreePath: path.join(worktreesDir, '返工执行'), branchName: '返工分支', baseSha: 'd'.repeat(64),
  });
  assert.equal(rebound.baseSha, 'd'.repeat(64));
});

test('重置保存原 Git 资源并清空失效字段，再发布和批准产生新版本与轮次', () => {
  const { task, subtasks: [subtask] } = pendingProposal();
  const running = store.approveProposal(task.id, task.proposalVersion);
  const oldTree = path.join(worktreesDir, '重置前');
  store.bindSubtaskExecution(subtask.id, {
    expectedVersion: task.proposalVersion, executionRunId: running.executionRunId!,
    executionId: store.getSubtask(subtask.id)!.executionId!,
  }, { worktreePath: oldTree, branchName: '旧分支', baseSha: 'e'.repeat(40) });
  store.updateTask(task.id, {
    integrationBranch: '旧集成分支', mergeCommit: legacyMerge,
    conflictInfo: { sourceBranch: '旧分支', targetBranch: 'main', conflictFiles: ['文件'] },
  });
  store.upsertSupervisorCliSession(task.id, first.workerId, subtask.id, '旧执行会话');
  assert.throws(() => store.resetProposal(task.id, {
    expectedVersion: task.proposalVersion, expectedStatus: running.status,
  }), { statusCode: 409 });
  store.updateSubtask(subtask.id, { status: 'FAILED' });
  const stopped = store.updateTask(task.id, { status: 'PAUSED_ATTENTION' });
  const reset = store.resetProposal(task.id, { expectedVersion: task.proposalVersion, expectedStatus: stopped.status });
  assert.equal(reset.previous.task.integrationBranch, '旧集成分支');
  assert.equal(reset.previous.subtasks.find((item) => item.id === subtask.id)?.worktreePath, oldTree);
  assert.equal(reset.task.status, 'NEW');
  assert.equal(reset.task.proposalMarkdown, '');
  assert.equal(reset.task.approvedProposalVersion, null);
  assert.equal(reset.task.integrationBranch, null);
  assert.equal(reset.task.mergeCommit, null);
  assert.equal(reset.task.conflictInfo, null);
  assert.equal(reset.task.executionRunId, null);
  assert.deepEqual(store.listSubtasks(task.id), []);
  assert.equal(store.getSupervisorCliSession(task.id, first.workerId, subtask.id), null);
  store.updateTask(task.id, { status: 'PLANNING' });
  const next = store.publishProposal(task.id, {
    expectedVersion: reset.task.proposalVersion, expectedStatus: 'PLANNING',
    proposalMarkdown: '新的方案', subtasks: [first],
  });
  assert.ok(next.task.proposalVersion > task.proposalVersion);
  assert.throws(() => store.updateTask(task.id, { proposalVersion: task.proposalVersion }), { statusCode: 409 });
  assert.throws(() => store.approveProposal(task.id, task.proposalVersion), { statusCode: 409 });
  const approved = store.approveProposal(task.id, next.task.proposalVersion);
  assert.notEqual(approved.executionRunId, running.executionRunId);
  assert.throws(() => store.getExecutionPlan(task.id, next.task.proposalVersion, running.executionRunId!), { statusCode: 409 });
});

test('兼容入口改派待审工人后，旧版本不能获批', () => {
  const { task, subtasks } = pendingProposal();
  const assigned = store.updateSubtask(subtasks[0].id, { workerId: second.workerId });
  assert.equal(assigned.workerId, second.workerId);
  assert.equal(assigned.reassignedFrom, first.workerId);
  const next = store.getTask(task.id)!;
  assert.ok(next.proposalVersion > task.proposalVersion);
  assert.ok(store.listSubtasks(task.id).every((item) => item.proposalVersion === next.proposalVersion));
  assert.throws(() => store.approveProposal(task.id, task.proposalVersion), { statusCode: 409 });
  assert.equal(store.approveProposal(task.id, next.proposalVersion).status, 'RUNNING');
});

test('已完成任务返工分配新轮次，旧审查与工作树归属可从快照核对', () => {
  const { task } = pendingProposal([{ ...first, ownedPaths: ['server/src'] }, second]);
  const running = store.approveProposal(task.id, task.proposalVersion);
  const expectedRun = { expectedVersion: task.proposalVersion, executionRunId: running.executionRunId! };
  const subtasks = store.listSubtasks(task.id);
  for (const item of subtasks) {
    const expected = { ...expectedRun, executionId: item.executionId! };
    store.bindSubtaskExecution(item.id, expected, {
      worktreePath: path.join(worktreesDir, item.id), branchName: item.id, baseSha: 'c'.repeat(40),
    });
    store.recordSubtaskReview(item.id, expected, 'd'.repeat(40), '审查确认的改动');
  }
  store.updateTask(task.id, { status: 'DONE', integrationBranch: '已合入的分支', mergeCommit: legacyMerge });
  const renewed = store.renewSubtaskExecution(subtasks[0].id, { ...expectedRun, executionId: subtasks[0].executionId! });
  assert.equal(renewed.previous.task.mergeCommit, legacyMerge);
  assert.ok(renewed.previous.subtasks.every((item) => item.worktreePath && item.reviewedSha));
  const reopened = store.getTask(task.id)!;
  assert.equal(reopened.status, 'RUNNING');
  assert.notEqual(reopened.executionRunId, running.executionRunId);
  assert.equal(reopened.mergeCommit, null);
  assert.equal(reopened.integrationBranch, null);
  assert.equal(store.getSubtask(subtasks[1].id)?.worktreePath, null);
  assert.throws(() => store.getExecutionPlan(task.id, task.proposalVersion, running.executionRunId!), { statusCode: 409 });
  assert.equal(store.getExecutionPlan(task.id, task.proposalVersion, reopened.executionRunId!).subtasks.length, 2);
});

test('替换失败保留原现场和会话，替换成功与删除时返回原 Git 资源', () => {
  const { task, subtasks: [old] } = pendingProposal([first]);
  const tree = path.join(worktreesDir, '待回收工作树');
  store.updateTask(task.id, {
    integrationBranch: '待回收集成分支', mergeCommit: legacyMerge,
    conflictInfo: { sourceBranch: '旧分支', targetBranch: 'main', conflictFiles: ['文件'] },
  });
  store.updateSubtask(old.id, { branchName: '待回收分支', worktreePath: tree });
  store.upsertSupervisorCliSession(task.id, first.workerId, old.id, '旧会话');
  const before = snapshot(task.id);
  withSecondInsertFault(() => store.replaceSubtasks(task.id, [second, first]));
  assert.deepEqual(snapshot(task.id), before);

  const replacement = store.replaceSubtasksWithResources(task.id, [second]);
  assert.equal(replacement.previous.task.integrationBranch, '待回收集成分支');
  assert.equal(replacement.previous.subtasks[0].worktreePath, tree);
  assert.equal(replacement.previous.subtasks[0].branchName, '待回收分支');
  assert.equal(replacement.task.integrationBranch, null);
  assert.equal(replacement.task.mergeCommit, null);
  assert.equal(replacement.task.conflictInfo, null);
  assert.equal(replacement.subtasks[0].worktreePath, null);
  assert.equal(store.getSupervisorCliSession(task.id, first.workerId, old.id), null);
  store.updateSubtask(replacement.subtasks[0].id, { worktreePath: tree, branchName: '删除前分支' });
  store.upsertSupervisorCliSession(task.id, second.workerId, replacement.subtasks[0].id, '删除前会话');
  const stopped = store.updateTask(task.id, { status: 'PAUSED_ATTENTION', integrationBranch: '删除前集成分支' });
  const expected = { expectedVersion: stopped.proposalVersion, expectedStatus: stopped.status };
  assert.throws(() => store.deleteTaskWithResources(task.id, { ...expected, expectedVersion: expected.expectedVersion - 1 }), { statusCode: 409 });
  const removed = store.deleteTaskWithResources(task.id, expected);
  assert.equal(removed?.task.integrationBranch, '删除前集成分支');
  assert.equal(removed?.subtasks[0].worktreePath, tree);
  assert.equal(removed?.subtasks[0].branchName, '删除前分支');
  assert.equal(store.getTask(task.id), null);
  assert.equal(store.getSupervisorCliSession(task.id, second.workerId, replacement.subtasks[0].id), null);
});

test('包含待修改路径的子任务禁止指派给只读工人，纯审查节点（ownedPaths 为空）允许指派', () => {
  const created = newTask();
  assert.throws(() => store.publishProposal(created.id, {
    expectedVersion: created.proposalVersion,
    expectedStatus: created.status,
    proposalMarkdown: '方案',
    subtasks: [{ ...first, workerId: 'codex-reviewer', ownedPaths: ['web/src/App.tsx'] }],
  }), { statusCode: 400 });

  const published = store.publishProposal(created.id, {
    expectedVersion: created.proposalVersion,
    expectedStatus: created.status,
    proposalMarkdown: '方案',
    subtasks: [second, { title: '只读验收', prompt: '只读审查代码', workerId: 'codex-reviewer', wave: 3, ownedPaths: [] }],
  });
  const [writeTask, reviewTask] = published.subtasks;
  assert.equal(reviewTask.workerId, 'codex-reviewer');
  assert.throws(() => store.reassignPendingSubtask(created.id, published.task.proposalVersion, writeTask.id, 'codex-reviewer'), { statusCode: 400 });
});
