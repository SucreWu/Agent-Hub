import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ProposalSubtaskInput } from '../src/types.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hub-flow-'));
const repo = path.join(root, 'repo');
const worktrees = path.join(root, 'trees');
const originalData = process.env.AGENT_HUB_DATA_DIR;
const originalTrees = process.env.AGENT_HUB_WORKTREES_DIR;
process.env.AGENT_HUB_DATA_DIR = root;
process.env.AGENT_HUB_WORKTREES_DIR = worktrees;
const { store, db } = await import('../src/db.js');
const { offerAction, captureActionScope, actionCard } = await import('../src/supervisorActions.js');
const { createRoundIntegration, createRoundWorktree } = await import('../src/git.js');

const fakeFile = path.join(root, 'cli.cjs');
const plannerFile = path.join(root, 'planner.json');
const traceFile = path.join(root, 'trace.jsonl');
const releaseFile = path.join(root, 'release');
const planner = '测试规划工人';
const worker = '测试执行工人';
const other = '另一执行工人';
let repoId: string;
let origin: string;
let service: ChildProcess;
let output = '';
const gitWaitMs = 180_000;

const fakeCli = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const [mode, trace, config, release] = process.argv.slice(2);",
  "const prompt = fs.readFileSync(0, 'utf8');",
  "fs.appendFileSync(trace, JSON.stringify({ mode, prompt, cwd: process.cwd() }) + '\\n');",
  "if (mode === 'worker') {",
  "  const delivery = prompt.match(/验收产物 (T-\\d+) ([12])/);",
  "  if (!delivery) { process.stderr.write('模拟执行暂停'); process.exit(8); }",
  "  const [, task, wave] = delivery;",
  "  const dir = path.join('server', 'src');",
  "  fs.mkdirSync(dir, { recursive: true });",
  "  if (wave === '2' && fs.readFileSync(path.join(dir, task + '-1.txt'), 'utf8') !== '第一波已通过') process.exit(11);",
  "  fs.writeFileSync(path.join(dir, task + '-' + wave + '.txt'), wave === '1' ? '第一波已通过' : '第二波已通过');",
  "  process.stdout.write('已生成验收文件'); process.exit(0);",
  "}",
  "const plan = JSON.parse(fs.readFileSync(config, 'utf8'));",
  "if (plan.write) fs.writeFileSync('unexpected.txt', '意外写入', 'utf8');",
  "function finish() { process.stdout.write(JSON.stringify({ result: plan.markdown }) + '\\n'); }",
  "if (plan.hold) {",
  `  const deadline = Date.now() + ${gitWaitMs * 2};`,
  "  const timer = setInterval(() => {",
  "    if (Date.now() >= deadline) process.exit(9);",
  "    if (fs.existsSync(release)) { clearInterval(timer); finish(); }",
  "  }, 15);",
  "} else finish();",
].join('\n');

const slowVerifier = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const root = process.env.AGENT_HUB_DATA_DIR;",
  "fs.writeFileSync(path.join(root, 'verify-started'), '');",
  "const deadline = Date.now() + 30000;",
  "const timer = setInterval(() => {",
  "  if (Date.now() >= deadline) process.exit(9);",
  "  if (fs.existsSync(path.join(root, 'verify-release'))) { clearInterval(timer); process.stdout.write('测试校验完成'); }",
  "}, 15);",
].join('\n');

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function until<T>(check: () => T, description: string, timeoutMs = 60_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  do {
    if (service?.exitCode != null) throw new Error('测试服务已退出：' + output);
    const result = check();
    if (result) return result;
    await delay(20);
  } while (Date.now() < end);
  throw new Error('等待超时：' + description + '\n' + output.slice(-1400));
}

function createRepo(directory: string, verifyCommand = ''): string {
  mkdirSync(directory);
  const localGit = (...args: string[]) => git('-C', directory, ...args);
  localGit('init', '-b', 'main');
  localGit('config', 'user.name', '测试工人');
  localGit('config', 'user.email', 'test@example.invalid');
  localGit('config', 'commit.gpgsign', 'false');
  if (verifyCommand) {
    writeFileSync(path.join(directory, 'verify.cjs'), slowVerifier, 'utf8');
    localGit('add', 'verify.cjs');
  }
  localGit('commit', '--allow-empty', '-m', '测试基线');
  return store.createRepo({ name: path.basename(directory), path: directory, defaultBranch: 'main', verifyCommand }).id;
}

before(async () => {
  repoId = createRepo(repo);
  writeFileSync(fakeFile, fakeCli, 'utf8');
  writeFileSync(traceFile, '', 'utf8');
  for (const id of [planner, worker, other]) {
    store.upsertWorker({
      ...codexTestWorker(id), engine: 'custom',
      extraArgs: [fakeFile, id === planner ? 'planner' : 'worker', traceFile, plannerFile, releaseFile],
    });
  }
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  service = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  service.stdout!.on('data', (chunk) => { output += chunk; });
  service.stderr!.on('data', (chunk) => { output += chunk; });
  origin = await until(() => output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], '服务监听动态端口');
});

after(async () => {
  if (service && service.exitCode === null && service.signalCode === null) {
    const stopped = once(service, 'exit');
    service.kill();
    await stopped;
  }
  db.close();
  if (originalData === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = originalData;
  if (originalTrees === undefined) delete process.env.AGENT_HUB_WORKTREES_DIR;
  else process.env.AGENT_HUB_WORKTREES_DIR = originalTrees;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function newTask(targetRepoId = repoId) {
  return store.createTask({ repoId: targetRepoId, title: '方案流转', requirement: '核对轮次与清单', architectDriver: 'manual' }).id;
}

function item(title: string): ProposalSubtaskInput {
  return { title, prompt: '执行用例 ' + title, workerId: worker, wave: 1, ownedPaths: ['server/src'], maxRetries: 0 };
}

function proposal(title: string) {
  return { proposalMarkdown: '# ' + title + '\n完整的技术方案', subtasks: [item(title)] };
}

function cliMarkdown(title: string) {
  return proposal(title).proposalMarkdown + '\n```json\n' + JSON.stringify({ subtasks: [item(title)] }) + '\n```';
}

function cliConfig(markdown: string, hold = false, write = false) {
  rmSync(releaseFile, { force: true });
  writeFileSync(plannerFile, JSON.stringify({ markdown, hold, write }), 'utf8');
}

function calls(mode: string, includedText = '') {
  return readFileSync(traceFile, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { mode: string; prompt: string; cwd: string })
    .filter((entry) => entry.mode === mode && entry.prompt.includes(includedText));
}

function trace(mode: string, includedText = ''): number {
  return calls(mode, includedText).length;
}

async function api(url: string, method = 'POST', body?: object) {
  const response = await fetch(origin + '/api/' + url, {
    method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { status: response.status, data: await response.json() };
}

function route(id: string, endpoint: string) {
  return 'tasks/' + id + '/' + endpoint;
}

async function submit(id: string, title: string) {
  const response = await api(route(id, 'proposal'), 'POST', { ...proposal(title), proposalVersion: store.getTask(id)!.proposalVersion });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.task.proposalMarkdown, proposal(title).proposalMarkdown);
  assert.equal(response.data.subtasks.length, 1);
  return response.data.task.proposalVersion as number;
}

function pending(id: string, subtasks: ProposalSubtaskInput[] = [item(id)]) {
  const task = store.getTask(id)!;
  return store.publishProposal(id, {
    expectedVersion: task.proposalVersion, expectedStatus: task.status, proposalMarkdown: '原方案', subtasks,
  }).task.proposalVersion;
}

function state(id: string) {
  const { updatedAt, ...task } = store.getTask(id)!;
  return { task, subtasks: store.listSubtasks(id) };
}

function phase(id: string) {
  return store.getTask(id)!.status;
}

function startPlan(id: string) {
  return api(route(id, 'plan'), 'POST', { workerId: planner });
}

function castVote(id: string, action: string, version?: unknown, comment = '审批意见') {
  return api(route(id, action), 'POST', { proposalVersion: version, comment, allowUnverified: true });
}

function chat(id: string, content: string) {
  return store.appendMessage(id, { role: 'assistant', mode: 'diagnose', workerId: worker, subtaskId: null, content });
}

function offerProposal(id: string, title: string) {
  const action = { type: 'update_proposal' as const, ...proposal(title) };
  const message = chat(id, '建议更新方案\n```hub-action\n' + JSON.stringify(action) + '\n```');
  offerAction(message, captureActionScope(id)!, action);
  return { ...action, ...actionCard(message) };
}

test('方案快照阻止未确认的免验证合入、待审附件增删及同长度内容替换', async () => {
  const id = newTask();
  const upload = { filename: '需求.txt', mimeType: 'text/plain', contentBase64: Buffer.from('首版').toString('base64') };
  assert.equal((await api(route(id, 'attachments'), 'POST', upload)).status, 201);
  const file = store.listAttachments(id)[0];
  const version = await submit(id, '带附件方案');
  assert.equal(store.getTask(id)?.approvalSnapshot?.attachmentCount, 1);
  const denied = await api(route(id, 'approve'), 'POST', { proposalVersion: version });
  assert.equal(denied.status, 409);
  assert.match(denied.data.error, /验收命令/);
  assert.equal((await api(route(id, 'attachments'), 'POST', upload)).status, 409);
  assert.equal((await api('attachments/' + file.id, 'DELETE')).status, 409);
  assert.equal(readFileSync(file.filePath, 'utf8'), '首版');
  writeFileSync(file.filePath, '新版');
  const changed = await castVote(id, 'approve', version);
  assert.equal(changed.status, 409);
  assert.match(changed.data.error, /附件/);
  assert.equal(phase(id), 'PENDING_APPROVAL');
  assert.equal(store.getTask(id)?.executionRunId, null);
});

test('方案校验角色、必改文件及交集，验证节点禁止免命令批准', async () => {
  const id = newTask();
  for (const patch of [
    { kind: 'implement', ownedPaths: [] }, { kind: 'review' }, { kind: 'other' },
    { requiredPaths: ['web/index.html'] }, { requiredPaths: ['server/src/**'] }, { acceptance: ' ' },
  ]) {
    const result = await api(route(id, 'proposal'), 'POST', { ...proposal('错误方案'), subtasks: [{ ...item('任务'), ...patch }] });
    assert.equal(result.status, 400, JSON.stringify(patch));
  }
  const result = await api(route(id, 'proposal'), 'POST', { ...proposal('验收方案'), subtasks: [
    { ...item('后端'), kind: 'implement', requiredPaths: ['server/src/required.ts'] },
    { ...item('兼容'), ownedPaths: ['server/src/required.ts'] },
    { ...item('验证'), wave: 2, kind: 'verify', ownedPaths: [] },
  ] });
  assert.equal(result.status, 200);
  assert.equal(result.data.task.approvalSnapshot.overlaps.length, 1);
  const denied = await castVote(id, 'approve', result.data.task.proposalVersion);
  assert.equal(denied.status, 409);
  assert.match(denied.data.error, /验证节点/);
});

test('手工发布逐项校验，历史监工动作可读，新动作从聊天消息发布完整清单', async () => {
  const id = newTask();
  const version = await submit(id, '手工发布');
  const old = state(id);
  for (const patch of [{ proposalMarkdown: '' }, { subtasks: [] }, { subtasks: [item('有效项'), { ...item('坏项'), wave: 0 }] }]) {
    assert.equal((await api(route(id, 'proposal'), 'POST', { ...proposal('错误方案'), ...patch, proposalVersion: version })).status, 400);
    assert.deepEqual(state(id), old);
  }

  const legacy = { type: 'update_proposal', proposalMarkdown: '历史正文' };
  chat(id, '建议更新方案\n```hub-action\n' + JSON.stringify(legacy) + '\n```');
  const action = offerProposal(id, '完整监工方案');
  const stale = offerProposal(id, '并发旧建议');
  const messages = await api(route(id, 'messages'), 'GET');
  assert.equal(messages.status, 200);
  assert.deepEqual(messages.data.map((message: { action: unknown }) => message.action), [legacy, action, stale]);
  const rejected = await api(route(id, 'actions'), 'POST', messages.data[0].action);
  assert.equal(rejected.status, 409);
  assert.match(rejected.data.error, /凭据/);
  assert.deepEqual(state(id), old);
  assert.equal((await api(route(id, 'actions'), 'POST', messages.data[1].action)).status, 200);
  assert.equal((await api(route(id, 'actions'), 'POST', action)).data.receipt.status, 'applied');
  assert.equal((await api(route(id, 'actions'), 'POST', { ...action, proposalMarkdown: '篡改卡片' })).status, 409);
  assert.equal((await api(route(id, 'actions'), 'POST', stale)).status, 409);
  assert.equal((await api(route(id, 'proposal'), 'POST', proposal('遗漏版本'))).status, 409);
  assert.equal((await api(route(id, 'proposal'), 'POST', { ...proposal('旧版本'), proposalVersion: version })).status, 409);
  const latest = state(id);
  assert.equal(latest.task.proposalVersion, version + 1);
  assert.equal(latest.task.status, 'PENDING_APPROVAL');
  assert.equal(latest.task.proposalMarkdown, action.proposalMarkdown);
  assert.deepEqual(latest.subtasks.map((entry) => [entry.title, entry.proposalVersion, entry.ownedPaths]),
    [[action.subtasks[0].title, version + 1, action.subtasks[0].ownedPaths]]);
});

test('改派推进整个待审版本，旧页面和非法或缺失版本均无法审批、改派或写入意见', async () => {
  const originalCalls = trace('worker');
  const id = newTask();
  const version = pending(id, [item('第一项'), item('第二项')]);
  const old = state(id);
  const url = 'subtasks/' + old.subtasks[0].id;
  const logs = store.listLogs(id);
  assert.equal((await api(url, 'PATCH', { workerId: other })).status, 409);
  assert.equal((await api(url, 'PATCH', { workerId: '未登记工人', proposalVersion: version })).status, 400);
  for (const action of ['approve', 'reject']) {
    assert.equal((await castVote('T-不存在', action)).status, 404);
    for (const invalid of [undefined, null, 0, -1, 1.5, String(version), version + 1]) {
      assert.equal((await castVote(id, action, invalid)).status, 409);
    }
  }
  assert.deepEqual(state(id), old);
  assert.deepEqual(store.listLogs(id), logs);
  const patched = await api(url, 'PATCH', { workerId: other, proposalVersion: version });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.workerId, other);
  const current = state(id);
  assert.deepEqual(current.subtasks.map((row) => [row.workerId, row.proposalVersion]),
    [[other, version + 1], [worker, version + 1]]);
  assert.equal(current.task.proposalVersion, version + 1);
  for (const action of ['approve', 'reject']) assert.equal((await castVote(id, action, version)).status, 409);
  assert.equal((await api(url, 'PATCH', { workerId: worker, proposalVersion: version })).status, 409);
  assert.deepEqual(state(id), current);
  assert.equal((await castVote(id, 'reject', version + 1, '重新划分职责')).status, 200);
  const rejected = state(id);
  assert.equal(rejected.task.status, 'PLANNING');
  assert.equal(rejected.task.approvalComment, '重新划分职责');
  const rejectedLogs = store.listLogs(id);
  for (const action of ['approve', 'reject']) assert.equal((await castVote(id, action, version + 1)).status, 409);
  assert.deepEqual(state(id), rejected);
  assert.deepEqual(store.listLogs(id), rejectedLogs);
  assert.equal(trace('worker'), originalCalls);
});

test('重复批准、批准与打回竞争只能认领一次；可恢复轮次复用原现场', async () => {
  for (const competing of ['approve', 'reject']) {
    const id = newTask();
    const version = pending(id);
    const results = await Promise.all([
      castVote(id, 'approve', version, '甲的决定'), castVote(id, competing, version, '乙的决定'),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const winner = results[0].status === 200 ? 0 : 1;
    const accepted = winner === 0 || competing === 'approve';
    const task = store.getTask(id)!;
    assert.equal(task.approvalComment, winner === 0 ? '甲的决定' : '乙的决定');
    assert.equal(store.listLogs(id).some((log) => log.message.includes(winner === 0 ? '乙的决定' : '甲的决定')), false);
    if (accepted) {
      assert.equal(task.approvedProposalVersion, version);
      assert.ok(task.executionRunId);
      await until(() => phase(id) === 'PAUSED_ATTENTION', '模拟工人退出并暂停', gitWaitMs);
      assert.equal(trace('worker', '执行用例 ' + id), 1);
      if (competing === 'approve') {
        const site = store.listSubtasks(id)[0];
        assert.equal((await api(route(id, 'resume'))).status, 200);
        await until(() => phase(id) === 'PAUSED_ATTENTION' && trace('worker', '执行用例 ' + id) === 2, '同一现场恢复一次', gitWaitMs);
        assert.equal(store.getTask(id)!.executionRunId, task.executionRunId);
        assert.equal(store.listSubtasks(id)[0].worktreePath, site.worktreePath);
      }
    } else {
      assert.equal(task.status, 'PLANNING');
      assert.equal(task.executionRunId, null);
      assert.equal(trace('worker', '执行用例 ' + id), 0);
    }
  }
});

test('批准后按波次实际派发，两个审查提交均进入默认分支', async () => {
  const id = newTask();
  const subtasks = [1, 2].map((wave) => ({ ...item('第 ' + wave + ' 波'), wave, prompt: '验收产物 ' + id + ' ' + wave }));
  const response = await api(route(id, 'proposal'), 'POST', { proposalMarkdown: '按依赖关系完成两项交付', subtasks });
  assert.equal(response.status, 200);
  const version = response.data.task.proposalVersion;
  assert.equal((await castVote(id, 'approve', version, '按波次执行')).status, 200);
  await until(() => ['DONE', 'PAUSED_ATTENTION', 'FAILED'].includes(phase(id)), '两波任务结束', gitWaitMs);
  const { task, subtasks: actual } = state(id);
  assert.equal(task.status, 'DONE', task.summaryReport);
  assert.equal(task.approvedProposalVersion, version);
  assert.ok(task.executionRunId);
  assert.equal(git('rev-parse', 'main'), task.mergeCommit);
  const dispatches = calls('worker', '验收产物 ' + id);
  assert.deepEqual(dispatches.map(({ prompt }) => prompt.match(/验收产物 T-\d+ ([12])/)?.[1]), ['1', '2']);
  assert.equal(actual.length, 2);
  for (const row of actual) {
    assert.equal(row.status, 'DONE');
    assert.ok(row.baseSha && row.reviewedSha);
    assert.notEqual(row.baseSha, row.reviewedSha);
    const filename = 'server/src/' + id + '-' + row.wave + '.txt';
    const content = row.wave === 1 ? '第一波已通过' : '第二波已通过';
    assert.equal(git('show', row.reviewedSha + ':' + filename), content);
    assert.equal(git('show', 'main:' + filename), content);
    git('merge-base', '--is-ancestor', row.reviewedSha, 'main');
  }
});

test('验收已启动后清单变为混版，成功的校验命令仍不能合入默认分支', async () => {
  const directory = path.join(root, 'verify-repo');
  const id = newTask(createRepo(directory, 'node verify.cjs'));
  const version = pending(id, [{ ...item('慢验收'), prompt: '验收产物 ' + id + ' 1' }]);
  const baseSha = git('-C', directory, 'rev-parse', 'main');
  const started = path.join(root, 'verify-started');
  const released = path.join(root, 'verify-release');
  try {
    assert.equal((await castVote(id, 'approve', version)).status, 200);
    await until(() => {
      const task = store.getTask(id)!;
      if (task.status === 'PAUSED_ATTENTION' || task.status === 'FAILED') throw new Error(task.summaryReport);
      return existsSync(started);
    }, '验收进程已就绪', gitWaitMs);
    assert.equal(phase(id), 'VERIFYING');
    const prior = store.listSubtasks(id)[0];
    assert.ok(prior.reviewedSha);
    assert.notEqual(prior.reviewedSha, baseSha);
    db.prepare('UPDATE subtasks SET proposal_version = ? WHERE id = ?').run(version - 1, prior.id);
    writeFileSync(released, '', 'utf8');
    await until(() => phase(id) !== 'VERIFYING', '验收完成并重新核对清单');
    const current = state(id);
    assert.equal(current.task.status, 'PAUSED_ATTENTION');
    assert.equal(current.task.mergeCommit, null);
    assert.equal(current.subtasks[0].reviewedSha, prior.reviewedSha);
    assert.equal(current.subtasks[0].proposalVersion, version - 1);
    assert.equal(git('-C', directory, 'rev-parse', 'main'), baseSha);
    assert.equal(trace('worker', '验收产物 ' + id), 1);
  } finally {
    writeFileSync(released, '', 'utf8');
  }
});

test('规划使用指定分支的独立工作树，目标移动后拒绝旧审批', async () => {
  const dir = path.join(root, 'plan-target');
  const targetRepo = createRepo(dir);
  const local = (...args: string[]) => git('-C', dir, ...args);
  local('switch', '-c', 'requested');
  writeFileSync(path.join(dir, 'only-target.txt'), '指定分支内容', 'utf8');
  local('add', 'only-target.txt');
  local('commit', '-m', '仅存在于目标分支');
  const targetSha = local('rev-parse', 'HEAD');
  local('switch', 'main');
  writeFileSync(path.join(dir, 'local.txt'), '未提交的主工作区内容', 'utf8');
  const title = '核对指定分支';
  const { id } = store.createTask({ repoId: targetRepo, targetBranch: 'requested', title, requirement: '只看目标分支', architectDriver: 'manual' });
  cliConfig(cliMarkdown(title), true);
  assert.equal((await startPlan(id)).status, 200);
  let cwd = '';
  try {
    const call = await until(() => calls('planner', title)[0], '规划器已启动');
    cwd = call.cwd;
    assert.notEqual(cwd, dir);
    assert.equal(git('-C', cwd, 'rev-parse', 'HEAD'), targetSha);
    assert.equal(readFileSync(path.join(cwd, 'only-target.txt'), 'utf8'), '指定分支内容');
    assert.equal(existsSync(path.join(cwd, 'local.txt')), false);
  } finally {
    writeFileSync(releaseFile, '', 'utf8');
  }
  await until(() => phase(id) !== 'PLANNING', '方案发布完毕');
  const published = store.getTask(id)!;
  assert.equal(published.status, 'PENDING_APPROVAL');
  assert.equal(published.approvalSnapshot?.targetSha, targetSha);
  assert.equal(existsSync(cwd), false);
  assert.equal(local('branch', '--show-current'), 'main');
  assert.equal(readFileSync(path.join(dir, 'local.txt'), 'utf8'), '未提交的主工作区内容');
  local('commit', '--allow-empty', '-m', '更新目标');
  local('branch', '-f', 'requested', 'HEAD');
  const rejected = await api(route(id, 'approve'), 'POST', { proposalVersion: published.proposalVersion, allowUnverified: true });
  assert.equal(rejected.status, 409, JSON.stringify(rejected.data));
  assert.match(rejected.data.error, /目标提交|目标分支/);
  assert.equal(phase(id), 'PENDING_APPROVAL');
  assert.equal(store.getTask(id)?.executionRunId, null);
});

test('规划器违规写入时阻止发布并保留独立现场，主工作区不受影响', async () => {
  const dir = path.join(root, 'dirty-plan');
  const targetRepo = createRepo(dir);
  const title = '规划器只读检查';
  const { id } = store.createTask({ repoId: targetRepo, title, requirement: '隔离违规写入', architectDriver: 'manual' });
  cliConfig(cliMarkdown(title), false, true);
  assert.equal((await startPlan(id)).status, 200);
  await until(() => store.listLogs(id).some((row) => row.level === 'error' && row.message.includes('只读检查')), '工作树检查失败');
  const { cwd } = calls('planner', title)[0];
  assert.equal(phase(id), 'NEW');
  assert.equal(store.getTask(id)?.proposalVersion, 0);
  assert.equal(existsSync(path.join(dir, 'unexpected.txt')), false);
  assert.equal(readFileSync(path.join(cwd, 'unexpected.txt'), 'utf8'), '意外写入');
  assert.equal(git('-C', dir, 'status', '--porcelain'), '');
});

test('规划期间目标分支发生变化，旧提交上的规划不得发布', async () => {
  const dir = path.join(root, 'moving-plan');
  const targetRepo = createRepo(dir);
  const title = '变更前的规划';
  const { id } = store.createTask({ repoId: targetRepo, title, requirement: '核对分支', architectDriver: 'manual' });
  cliConfig(cliMarkdown(title), true);
  assert.equal((await startPlan(id)).status, 200);
  try {
    await until(() => trace('planner', title) === 1, '规划中等待目标移动');
    git('-C', dir, 'commit', '--allow-empty', '-m', '规划期间推进目标');
  } finally {
    writeFileSync(releaseFile, '', 'utf8');
  }
  await until(() => phase(id) !== 'PLANNING', '过期规划已退场');
  assert.equal(phase(id), 'NEW');
  assert.equal(store.getTask(id)?.proposalVersion, 0);
  assert.ok(store.listLogs(id).some((row) => row.message.includes('目标提交已变化')));
});

test('Git 目标分支不存在时禁止使用当前分支规划', async () => {
  const title = '无效目标规划';
  const { id } = store.createTask({ repoId, title, targetBranch: 'unknown', requirement: '指定分支', architectDriver: 'manual' });
  cliConfig(cliMarkdown(title));
  assert.equal((await startPlan(id)).status, 200);
  await until(() => store.listLogs(id).some((row) => row.level === 'error' && row.message.includes('unknown')), '目标分支缺失');
  assert.equal(phase(id), 'NEW');
  assert.equal(trace('planner', title), 0);
});

test('同一规划工人限额一时跨任务排队，前一任务结束后释放名额', async () => {
  const jobs = ['第一个规划', '第二个规划'].map((title) =>
    store.createTask({ repoId, title, requirement: '共享实例', architectDriver: 'manual' }));
  cliConfig(cliMarkdown('共享实例规划'), true);
  assert.equal((await startPlan(jobs[0].id)).status, 200);
  try {
    await until(() => trace('planner', jobs[0].title) === 1, '前一规划已启动');
    assert.equal((await startPlan(jobs[1].id)).status, 200);
    assert.ok(store.listLogs(jobs[1].id).some((row) => row.message.includes('规划已排队')));
    assert.equal(trace('planner', jobs[1].title), 0);
  } finally {
    writeFileSync(releaseFile, '', 'utf8');
  }
  await until(() => jobs.every(({ id }) => phase(id) !== 'PLANNING'), '规划结束');
  for (const { id, title } of jobs) {
    assert.equal(phase(id), 'PENDING_APPROVAL');
    assert.equal(trace('planner', title), 1);
  }
});

test('无效 CLI 输出保留原版本、清单、意见及可恢复状态', async () => {
  const initial = newTask();
  const initialState = state(initial);
  cliConfig('首次规划缺少清单');
  assert.equal((await startPlan(initial)).status, 200);
  await until(() => store.listLogs(initial).some((row) => row.level === 'warn' || row.level === 'error') &&
    phase(initial) === 'NEW', '无效首次规划恢复待设计');
  assert.deepEqual(state(initial), initialState);
  const id = newTask();
  pending(id);
  const cases = [
    '只有正文',
    '# 正文\n```json\n{"subtasks":[}\n```',
    '# 正文\n```json\n{"subtasks":[]}\n```',
    '# 正文\n```json\n' + JSON.stringify({ subtasks: [item('正常'), { ...item('非法'), workerId: '坏工人' }] }) + '\n```',
  ];
  for (const [index, markdown] of cases.entries()) {
    if (index === 2) {
      store.approveProposal(id, store.getTask(id)!.proposalVersion, '仍可恢复');
      store.updateTask(id, { status: 'PAUSED_ATTENTION' });
    }
    const old = state(id);
    const errors = () => store.listLogs(id).filter((row) => row.level === 'error' || row.level === 'warn').length;
    const count = errors();
    cliConfig(markdown);
    assert.equal((await startPlan(id)).status, 200);
    await until(() => errors() > count && phase(id) === old.task.status, '无效输出处理完毕');
    assert.deepEqual(state(id), old);
  }
});

test('延迟的 CLI 结果同时检查状态、版本，保留后提交的方案和审批意见', async () => {
  for (const changeStatus of [true, false]) {
    const id = newTask();
    const version = pending(id);
    cliConfig(cliMarkdown('延迟结果'), true);
    const start = trace('planner');
    assert.equal((await startPlan(id)).status, 200);
    await until(() => trace('planner') === start + 1, '规划器等待放行');
    try {
      const before = state(id);
      assert.equal((await api(route(id, 'reset-proposal'))).status, 409);
      assert.equal((await api('tasks/' + id, 'DELETE')).status, 409);
      assert.deepEqual(state(id), before);
      if (changeStatus) {
        // 规划尚未结束，用户仍可批准当前有效版本并立即派发。
        assert.equal((await castVote(id, 'approve', version, '并发批准')).status, 200);
        await until(() => phase(id) === 'PAUSED_ATTENTION', '规划期间启动获批轮次', gitWaitMs);
        assert.equal(trace('worker', '执行用例 ' + id), 1);
        assert.equal(store.getTask(id)!.approvalComment, '并发批准');
      } else {
        const planningStatus = phase(id);
        const newer = await submit(id, '后提交方案');
        assert.equal(newer, version + 1);
        // 让新版处于与旧请求相同的状态，单独检验版本守卫。
        store.updateTask(id, { status: planningStatus, approvalComment: '新版规划中' });
      }
      const expected = state(id);
      writeFileSync(releaseFile, '', 'utf8');
      await until(() => store.listLogs(id).some((row) => /忽略|过期|已变更/.test(row.message)), '丢弃迟到的规划结果');
      assert.deepEqual(state(id), expected);
    } finally {
      writeFileSync(releaseFile, '', 'utf8');
    }
  }
});

test('恢复拒绝未获批、非暂停及空或混版清单和旧完成记录，保持仓库与数据原样', async () => {
  assert.equal((await api(route('T-不存在', 'resume'))).status, 404);
  const branches = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  for (const condition of ['未批准', '运行中', '清单为空', '混版', '旧完成', '无审查记录']) {
    const id = newTask();
    const version = pending(id, [item(id), item('其余项')]);
    if (condition !== '未批准') store.approveProposal(id, version);
    if (condition !== '运行中') store.updateTask(id, { status: 'PAUSED_ATTENTION' });
    if (condition === '清单为空') db.prepare('DELETE FROM subtasks WHERE task_id = ?').run(id);
    if (condition === '混版') db.prepare('UPDATE subtasks SET proposal_version = ? WHERE id = ?').run(version - 1, id + '-S2');
    if (condition === '旧完成') db.prepare("UPDATE subtasks SET status = 'DONE', execution_id = NULL WHERE task_id = ?").run(id);
    if (condition === '无审查记录') db.prepare("UPDATE subtasks SET status = 'DONE' WHERE task_id = ?").run(id);
    const old = state(id);
    assert.equal((await api(route(id, 'resume'))).status, 409, condition);
    assert.deepEqual(state(id), old, condition);
    assert.equal(trace('worker', '执行用例 ' + id), 0, condition);
    assert.equal(git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), branches);
  }
});

for (const operation of ['手工发布', '监工发布', '规划发布', '重置', '删除']) {
  test(operation + '解绑旧轮次并清理受管现场，保留需要人工处理的数据', async () => {
    const id = newTask();
    const includeDirty = operation === '手工发布';
    const version = pending(id, includeDirty ? [item('干净现场'), item('有手工修改')] : [item('干净现场')]);
    const approval = store.approveProposal(id, version);
    const scope = { repoPath: repo, taskId: id, roundId: approval.executionRunId!, worktreesRoot: worktrees };
    const integration = await createRoundIntegration(scope, 'main');
    store.updateTask(id, { integrationBranch: integration.branchName });
    const trees = [];
    for (const subtask of store.listSubtasks(id)) {
      const tree = await createRoundWorktree(scope, subtask.executionId!, integration.branchName);
      trees.push(tree);
      store.bindSubtaskExecution(subtask.id, {
        expectedVersion: version, executionRunId: scope.roundId, executionId: subtask.executionId!,
      }, { ...tree, baseSha: tree.baselineSha });
      store.upsertSupervisorCliSession(id, worker, subtask.id, '旧现场会话');
    }
    if (includeDirty) writeFileSync(path.join(trees[1].worktreePath, '未提交.txt'), '原始内容', 'utf8');
    store.upsertSupervisorCliSession(id, worker, null, '任务会话');
    chat(id, '需要保留的任务级上下文');
    store.updateTask(id, { status: 'PAUSED_ATTENTION' });
    const suggestion = operation === '监工发布' ? offerProposal(id, operation) : undefined;
    const history = store.listMessages(id);

    switch (operation) {
      case '手工发布':
        await submit(id, operation);
        break;
      case '监工发布':
        assert.equal((await api(route(id, 'actions'), 'POST', suggestion)).status, 200);
        break;
      case '规划发布':
        cliConfig(cliMarkdown(operation));
        assert.equal((await startPlan(id)).status, 200);
        await until(() => store.getTask(id)!.proposalVersion === version + 1, '规划提交新版');
        break;
      case '重置':
        assert.equal((await api(route(id, 'reset-proposal'))).status, 200);
        break;
      case '删除':
        assert.equal((await api('tasks/' + id, 'DELETE')).status, 200);
        break;
    }

    await until(() => !existsSync(trees[0].worktreePath), '清理旧工作树');
    await until(() => !git('branch', '--list', integration.branchName), '清理旧集成分支');
    assert.equal(git('branch', '--list', trees[0].branchName), '');
    if (includeDirty) {
      assert.equal(readFileSync(path.join(trees[1].worktreePath, '未提交.txt'), 'utf8'), '原始内容');
      assert.ok(git('branch', '--list', trees[1].branchName));
    }
    assert.equal(store.getSupervisorCliSession(id, worker, id + '-S1'), null);
    if (operation === '删除') {
      assert.equal((await api('tasks/' + id, 'GET')).status, 404);
      assert.deepEqual(store.listSubtasks(id), []);
      return;
    }

    const current = state(id);
    assert.equal(current.task.executionRunId, null);
    assert.equal(current.task.approvedProposalVersion, null);
    assert.equal(current.task.integrationBranch, null);
    assert.equal(store.getSupervisorCliSession(id, worker, null), '任务会话');
    assert.deepEqual(store.listMessages(id), history);
    if (operation === '重置') {
      assert.equal(current.task.status, 'NEW');
      assert.equal(current.task.proposalMarkdown, '');
      assert.deepEqual(current.subtasks, []);
    } else {
      assert.equal(current.task.status, 'PENDING_APPROVAL');
      assert.equal(current.task.proposalVersion, version + 1);
      assert.ok(current.task.proposalMarkdown.includes(proposal(operation).proposalMarkdown));
      assert.deepEqual(current.subtasks.map((row) => [
        row.title, row.proposalVersion, row.executionId, row.worktreePath, row.branchName, row.baseSha, row.reviewedSha,
      ]), [[operation, version + 1, null, null, null, null, null]]);
    }
  });
}
