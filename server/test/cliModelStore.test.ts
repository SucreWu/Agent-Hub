import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import type { ReasoningEffort } from '../src/types.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'hub-cli-store-'));
const previous = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = root;
const { db, migrateCliModelStore, store } = await import('../src/db.js');
store.upsertWorker(codexTestWorker());
after(async () => {
  db.close();
  if (previous === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = previous;
  await rm(root, { recursive: true, force: true });
});

function pending() {
  const task = store.createTask({ repoId: 'repo-agent-hub', title: '配置模型', requirement: '验证配置继承' });
  return store.publishProposal(task.id, {
    expectedStatus: task.status, expectedVersion: task.proposalVersion, proposalMarkdown: '测试方案',
    subtasks: [{ title: '修改代码', prompt: '按方案执行', workerId: 'codex-main', model: 'first', reasoningEffort: 'high' }],
  });
}

test('旧表重复迁移保留已有行，模型和强度按层级使用空默认值', () => {
  const legacy = new DatabaseSync(':memory:');
  try {
    for (const table of ['workers', 'subtasks', 'task_messages']) {
      legacy.exec(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY); INSERT INTO ${table} VALUES (1)`);
    }
    migrateCliModelStore(legacy);
    migrateCliModelStore(legacy);
    assert.equal(legacy.prepare('SELECT reasoning_effort FROM workers').get()?.reasoning_effort, '');
    assert.deepEqual({ ...legacy.prepare('SELECT model, reasoning_effort FROM subtasks').get() }, { model: '', reasoning_effort: '' });
    assert.equal(legacy.prepare('SELECT reasoning_effort FROM task_messages').get()?.reasoning_effort, null);
    assert.equal(legacy.prepare('PRAGMA index_list(cli_usage_records)').all().length, 2);
  } finally {
    legacy.close();
  }
});

test('工人默认强度可写入和清空，旧调用省略字段会保留配置', () => {
  const worker = { ...store.getWorker('codex-main')!, id: '测试工人', reasoningEffort: 'high' as const };
  store.upsertWorker(worker);
  const { reasoningEffort, ...oldInput } = worker;
  assert.equal(store.upsertWorker(oldInput).reasoningEffort, reasoningEffort);
  assert.throws(() => store.upsertWorker({ ...worker, reasoningEffort: '不支持' as ReasoningEffort }));
  assert.equal(store.getWorker(worker.id)?.reasoningEffort, 'high');
  assert.equal(store.upsertWorker({ ...worker, reasoningEffort: '' }).reasoningEffort, '');
});

test('待审模型变更推进方案版本，改派清空未显式提供的覆写并保留转派记录', () => {
  store.upsertWorker({ ...store.getWorker('codex-main')!, id: 'kimi-coder', engine: 'kimi', commandPath: process.execPath });
  const { task, subtasks: [item] } = pending();
  assert.equal(item.model, 'first');
  assert.equal(item.reasoningEffort, 'high');
  const next = store.updatePendingSubtaskConfig(task.id, task.proposalVersion, item.id, { model: 'second' });
  assert.equal(next.proposalVersion, task.proposalVersion + 1);
  const updated = store.getSubtask(item.id)!;
  assert.deepEqual([updated.model, updated.reasoningEffort, updated.reassignedAt, updated.reassignedFrom], ['second', 'high', null, null]);
  assert.throws(() => store.updatePendingSubtaskConfig(task.id, task.proposalVersion, item.id, { workerId: 'kimi-coder' }), { statusCode: 409 });
  const reassigned = store.reassignPendingSubtask(task.id, next.proposalVersion, item.id, 'kimi-coder');
  const changed = store.getSubtask(item.id)!;
  assert.deepEqual([changed.workerId, changed.model, changed.reasoningEffort, changed.reassignedFrom], ['kimi-coder', '', '', item.workerId]);
  assert.ok(changed.reassignedAt);
  store.updatePendingSubtaskConfig(task.id, reassigned.proposalVersion, item.id, { reasoningEffort: 'low' });
  assert.equal(store.getSubtask(item.id)?.reassignedAt, changed.reassignedAt);
});

test('仅暂停或失败任务中可重试的子任务允许就地更换模型', () => {
  const { task, subtasks: [item] } = pending();
  assert.throws(() => store.updateSubtaskModelConfig(item.id, { model: 'new' }), { statusCode: 409 });
  for (const status of ['PAUSED_ATTENTION', 'PAUSED_QUOTA', 'FAILED'] as const) {
    store.updateTask(task.id, { status });
    for (const subStatus of ['PENDING', 'FAILED', 'PAUSED_QUOTA'] as const) {
      store.updateSubtask(item.id, { status: subStatus });
      const changed = store.updateSubtaskModelConfig(item.id, { model: status, reasoningEffort: 'medium' });
      assert.equal(changed.model, status);
      assert.equal(changed.reasoningEffort, 'medium');
    }
    for (const subStatus of ['RUNNING', 'VERIFYING', 'DONE'] as const) {
      store.updateSubtask(item.id, { status: subStatus });
      assert.throws(() => store.updateSubtaskModelConfig(item.id, { model: 'new' }), { statusCode: 409 });
    }
  }
});

test('消息发送时的模型和强度在排队与重复投递后仍可读取', () => {
  const { task } = pending();
  const input = {
    requestId: '同一请求', subtaskId: null, workerId: 'codex-main', mode: 'diagnose' as const,
    deliveryMode: 'queue' as const, content: '查看任务', model: 'chat-model', reasoningEffort: 'xhigh' as const,
  };
  const { message } = store.enqueueUserMessage(task.id, input);
  assert.equal(message.model, 'chat-model');
  assert.equal(message.reasoningEffort, 'xhigh');
  assert.equal(store.enqueueUserMessage(task.id, { ...input, model: 'other' }).created, false);
  assert.deepEqual(store.getMessageByRequestId(task.id, input.requestId), message);
  const reply = store.appendMessage(task.id, { subtaskId: null, workerId: input.workerId, mode: input.mode, role: 'assistant',
    content: '已检查', model: 'actual-model', reasoningEffort: 'medium' });
  assert.equal(reply.model, 'actual-model');
  assert.equal(store.listMessages(task.id).at(-1)?.reasoningEffort, 'medium');
});

test('每次执行独立记账，引擎与模型聚合正确且缓存输入单列统计', () => {
  const input = { engine: 'codex' as const, workerId: 'codex-main', source: 'planner' as const, model: 'alpha',
    inputTokens: 12, cachedInputTokens: 8, outputTokens: 4, reasoningEffort: 'medium' as const };
  const first = store.recordCliUsage(input);
  assert.ok(first.id);
  assert.ok(first.createdAt);
  store.recordCliUsage({ ...input, exitCode: 1 });
  const last = store.recordCliUsage({ ...input, model: '', outputTokens: 6 });
  store.recordCliUsage({ engine: 'kimi', workerId: 'kimi-coder', source: 'subtask' });
  const stats = store.getLocalUsageStatsByEngine();
  assert.deepEqual(stats.codex, {
    totalRuns: 3, totalInputTokens: 36, totalCachedInputTokens: 24, totalOutputTokens: 14,
    lastUsedAt: last.createdAt, byModel: [
      { model: 'alpha', runs: 2, inputTokens: 24, cachedInputTokens: 16, outputTokens: 8 },
      { model: 'default', runs: 1, inputTokens: 12, cachedInputTokens: 8, outputTokens: 6 },
    ],
  });
  assert.equal(stats.kimi.totalRuns, 1);
  assert.equal(stats.agy.totalRuns, 0);
  assert.deepEqual(stats.custom.byModel, []);
});
