import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { classifyCliError, isQuotaOrRateLimitMessage } from '../src/quota.js';
import type { ProposalSubtaskInput } from '../src/types.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hub-run-'));
const saved = { data: process.env.AGENT_HUB_DATA_DIR, trees: process.env.AGENT_HUB_WORKTREES_DIR };
process.env.AGENT_HUB_DATA_DIR = root;
process.env.AGENT_HUB_WORKTREES_DIR = path.join(root, 'trees');
const { store, db } = await import('../src/db.js');
const {
  cleanupPreviousExecution, dispatchSupervisorAction, hasActiveExecution, resolveConflictWithCli,
  resumeApprovedTask, runApprovedTask,
} = await import('../src/orchestrator.js');
const { reviewCommit } = await import('../src/git.js');
const { requestWorkerSlot } = await import('../src/workerSlots.js');

after(async () => {
  // 编排收尾会在下一轮事件循环检查监工队列，等该查询结束后再关闭临时数据库。
  await nextTurn();
  db.close();
  for (const [key, value] of Object.entries({
    AGENT_HUB_DATA_DIR: saved.data, AGENT_HUB_WORKTREES_DIR: saved.trees,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// 每位工人由独立的脚本配置驱动。启动即记录真实工作目录与提交，再按配置自提交或留下工作树改动。
const workerScript = path.join(root, 'worker.cjs');
writeFileSync(workerScript, `
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const config = process.env.AGENT_HUB_TEST_CONFIG || process.argv[2];
const original = JSON.parse(fs.readFileSync(config, 'utf8'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
const prompt = fs.readFileSync(0, 'utf8');
const plan = prompt.includes('本轮自动返工') && original.repair ? original.repair : original;
const args = process.argv.slice(2);
fs.appendFileSync(config + '.log', JSON.stringify({
  cwd: process.cwd(), head: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'), prompt, args,
}) + '\\n');
if (plan.holdUntil) {
  const end = Date.now() + 180000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(plan.holdUntil)) {
    if (Date.now() >= end) process.exit(9);
    Atomics.wait(wait, 0, 0, 25);
  }
}
function write(files) {
  for (const [name, content] of Object.entries(files || {})) fs.writeFileSync(name, content);
}
for (const name of plan.remove || []) fs.unlinkSync(name);
if (plan.committed) {
  write(plan.committed);
  git('add', '-A');
  git('commit', '-m', '工人自行提交');
}
if (plan.staged) {
  write(plan.staged);
  git('add', '--', ...Object.keys(plan.staged));
}
write(plan.files);
if (plan.emptyCommit) git('commit', '--allow-empty', '-m', '仅调整提交记录');
if (plan.sessionId) {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: plan.sessionId }) + '\\n');
}
if (plan.output) process.stdout.write(plan.output + '\\n');
if (plan.fail) {
  process.stderr.write(typeof plan.fail === 'string' ? plan.fail : '模拟工人中断');
  process.exit(1);
}
if (!plan.output) process.stdout.write('已交付');
`, 'utf8');

const windows = process.platform === 'win32';
const sessionCli = path.join(root, windows ? 'worker.cmd' : 'worker.sh');
writeFileSync(sessionCli, windows
  ? '@echo off\r\n"%AGENT_HUB_TEST_NODE%" "%~dp0worker.cjs" %*\r\n'
  : '#!/bin/sh\nexec "$AGENT_HUB_TEST_NODE" "$(dirname "$0")/worker.cjs" "$@"\n', { encoding: 'utf8', mode: 0o755 });

type Work = {
  committed?: Record<string, string>; staged?: Record<string, string>; files?: Record<string, string>;
  fail?: boolean | string; holdUntil?: string; sessionId?: string; output?: string;
  repair?: Work; remove?: string[]; emptyCommit?: boolean;
};
let nextId = 0;
function worker(plan: Work, engine: 'custom' | 'agy' = 'custom') {
  const id = 'worker-' + ++nextId;
  const config = path.join(root, id + '.json');
  const set = (value: Work) => writeFileSync(config, JSON.stringify(value));
  set(plan);
  store.upsertWorker({
    ...codexTestWorker(id), engine,
    ...(engine === 'agy'
      ? { commandPath: sessionCli, extraArgs: [], envVars: { AGENT_HUB_TEST_NODE: process.execPath, AGENT_HUB_TEST_CONFIG: config } }
      : { commandPath: process.execPath, extraArgs: [workerScript, config] }),
  });
  function calls(): { cwd: string; head: string; branch: string; prompt: string; args: string[] }[] {
    if (!existsSync(config + '.log')) return [];
    return readFileSync(config + '.log', 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  }
  return { id, set, calls };
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

function repository(verifierSource?: string) {
  const repo = mkdtempSync(path.join(root, 'repo-'));
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'worker@example.invalid');
  git(repo, 'config', 'user.name', '测试工人');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repo, 'common.txt'), '初始\n');
  if (verifierSource) writeFileSync(path.join(repo, 'verify.cjs'), verifierSource, 'utf8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', '测试基线');
  const repoId = store.createRepo({
    name: path.basename(repo), path: repo, defaultBranch: 'main', verifyCommand: verifierSource ? 'node verify.cjs' : '',
  }).id;
  return { repo, repoId, base: git(repo, 'rev-parse', 'main') };
}

function task(repoId: string) {
  return store.createTask({ repoId, title: '执行审查', requirement: '按文件范围交付', architectDriver: 'manual' }).id;
}

function item(w: ReturnType<typeof worker>, ownedPaths: string[], wave = 1): ProposalSubtaskInput {
  return { workerId: w.id, title: w.id, prompt: '请交付约定文件', wave, ownedPaths, maxRetries: 0 };
}

function approve(id: string, subtasks: ProposalSubtaskInput[]) {
  const old = store.getTask(id)!;
  const plan = store.publishProposal(id, {
    expectedStatus: old.status, expectedVersion: old.proposalVersion, proposalMarkdown: '按波次执行', subtasks,
  });
  return store.approveProposal(id, plan.task.proposalVersion);
}

async function until(check: () => boolean, message: string) {
  const end = Date.now() + 180_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error('等待超时：' + message);
    await delay(25);
  }
}

async function idle(id: string) {
  await until(() => !hasActiveExecution(id), '编排结束 ' + id);
  return store.getTask(id)!;
}

test('验收暂停时集成分支被手动追加未授权提交，恢复拒绝合入并保留现场', async () => {
  const ready = path.join(root, '通过验收');
  const { repo, repoId, base } = repository(`if (!require('node:fs').existsSync(${JSON.stringify(ready)})) process.exit(1);`);
  const w = worker({ files: { 'ok.txt': '授权成果' } });
  const id = task(repoId);
  await runApprovedTask(approve(id, [item(w, ['ok.txt'])]));
  const firstPause = paused(id);
  assert.match(firstPause.summaryReport, /候选校验命令失败/);
  const branch = firstPause.integrationBranch!;
  const recorded = git(repo, 'rev-parse', 'refs/agent-hub/heads/' + branch);
  assert.equal(recorded, git(repo, 'rev-parse', branch));
  git(repo, 'switch', branch);
  writeFileSync(path.join(repo, 'outside.txt'), '未授权改动');
  git(repo, 'add', 'outside.txt');
  git(repo, 'commit', '-m', '手动修改集成分支');
  git(repo, 'switch', 'main');
  writeFileSync(ready, '可以通过校验');
  resumeApprovedTask(id);
  await idle(id);
  assert.match(paused(id).summaryReport, /集成分支已偏离/);
  assert.equal(git(repo, 'rev-parse', 'main'), base);
  assert.equal(git(repo, 'show', branch + ':outside.txt'), '未授权改动');
  assert.equal(git(repo, 'rev-parse', 'refs/agent-hub/heads/' + branch), recorded);
  assert.equal(w.calls().length, 1);
});

test('发布事务进行时拒绝暂停，完成后本地提交和数据库一致', async () => {
  const { hasPendingDelivery } = await import('../src/deliveryJournal.js');
  const { pauseRunningTask } = await import('../src/orchestrator.js');
  const { repo, repoId, base } = repository();
  const w = worker({ files: { 'ok.txt': '交付成果' } });
  const id = task(repoId);
  const approved = approve(id, [item(w, ['ok.txt'])]);
  const running = runApprovedTask(approved);
  try {
    await until(() => !hasActiveExecution(id) || hasPendingDelivery(approved), '目标进入发布事务');
    assert.ok(hasPendingDelivery(approved), store.getTask(id)?.summaryReport);
    await assert.rejects(pauseRunningTask(id), /暂时无法暂停/);
  } finally {
    await running;
  }
  assert.notEqual(done(id, repo).mergeCommit, base);
  assert.equal(hasPendingDelivery(approved), false);
});

test('重启对账仅补记已经落地的候选，未发布的中断仍暂停且不重放 Git 命令', async () => {
  const { beginDelivery, hasPendingDelivery } = await import('../src/deliveryJournal.js');
  const { recoverApplication } = await import('../src/recoverApplication.js');
  for (const published of [true, false]) {
    const { repo, repoId, base } = repository();
    const w = worker({ files: { 'ok.txt': '交付成果' } });
    const id = task(repoId);
    const approved = approve(id, [item(w, ['ok.txt'])]);
    git(repo, 'switch', '-c', 'candidate');
    writeFileSync(path.join(repo, 'ok.txt'), '交付成果');
    git(repo, 'add', 'ok.txt');
    git(repo, 'commit', '-m', '产生已验收候选');
    const candidate = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'switch', 'main');
    store.updateTask(id, { status: 'VERIFYING' });
    beginDelivery(approved, store.getRepo(repoId)!, 'main', base, candidate, '验收报告 ' + candidate);
    if (published) git(repo, 'merge', '--ff-only', 'candidate');
    await recoverApplication();
    await recoverApplication();
    assert.equal(hasPendingDelivery(approved), false);
    assert.equal(w.calls().length, 0);
    assert.equal(git(repo, 'rev-parse', 'main'), published ? candidate : base);
    if (published) assert.equal(done(id, repo).mergeCommit, candidate);
    else assert.equal(paused(id).status, 'PAUSED_ATTENTION');
  }
});

const passReview = JSON.stringify({ verdict: 'PASS', summary: '核验通过', blockers: [] });

test('交付前返工上游时从最后有效检查点新建集成现场，不携带旧版下游文件', async () => {
  const { repo, repoId } = repository();
  const a = worker({ files: { 'a.txt': '第一版' } });
  const b = worker({ files: { 'obsolete.txt': '旧内容' } });
  const c = worker({ output: JSON.stringify({ verdict: 'REJECT', summary: '上游需要修订', blockers: [] }) });
  const id = task(repoId);
  await runApprovedTask(approve(id, [item(a, ['a.txt']), item(b, ['obsolete.txt', 'b.txt'], 2), item(c, [], 3)]));
  const original = paused(id);
  const [first, second] = store.listSubtasks(id);
  const previous = git(repo, 'rev-parse', original.integrationBranch!);
  a.set({ files: { 'a.txt': '第二版' } });
  b.set({ files: { 'b.txt': '改版结果' } });
  c.set({ output: passReview });
  await dispatchSupervisorAction(id, { type: 'rework_subtask', subtaskId: first.id, instruction: '调整上游' });
  await idle(id);
  const result = done(id, repo);
  const [redone, revised, checked] = store.listSubtasks(id);
  assert.notEqual(result.integrationBranch, original.integrationBranch);
  assert.equal(git(repo, 'rev-parse', original.integrationBranch!), previous);
  assert.equal(git(repo, 'show', previous + ':obsolete.txt'), '旧内容');
  assert.equal(redone.baseSha, second.baseSha);
  assert.equal(git(repo, 'show', revised.baseSha + ':a.txt'), '第二版');
  assert.equal(git(repo, 'ls-tree', '--name-only', 'main', '--', 'obsolete.txt'), '');
  assert.equal(git(repo, 'show', 'main:b.txt'), '改版结果');
  assert.equal(checked.checkedTree, git(repo, 'rev-parse', 'main^{tree}'));
  assert.equal(c.calls().length, 2);
});

test('开发成功但只读审查拒绝时禁止发布，补充审查通过后才交付同一文件树', async () => {
  const { repo, repoId, base } = repository('process.exit(0);');
  const writer = worker({ files: { 'result.txt': '交付内容' } });
  const reviewer = worker({ output: JSON.stringify({ verdict: 'REJECT', summary: '拒绝交付', blockers: ['缺少场景'] }) });
  const id = task(repoId);
  await runApprovedTask(approve(id, [item(writer, ['result.txt']), item(reviewer, [], 2)]));
  const [, rejected] = store.listSubtasks(id);
  assert.equal(rejected.verdict, 'REJECT', rejected.errorMessage ?? rejected.lastOutput);
  assert.match(rejected.reviewSummary!, /缺少场景/);
  paused(id);
  assert.equal(git(repo, 'rev-parse', 'main'), base);
  reviewer.set({ output: passReview });
  resumeApprovedTask(id);
  await idle(id);
  assert.match(done(id, repo).summaryReport, /核验通过/);
  const [, reviewed] = store.listSubtasks(id);
  assert.equal(reviewed.checkedTree, git(repo, 'rev-parse', 'main^{tree}'));
  assert.equal(reviewed.verdict, 'PASS');
  assert.equal(writer.calls().length, 1);
  assert.equal(reviewer.calls().length, 2);
});

test('同波验证未见开发产出时，按最终候选文件树重新验收', async () => {
  const { repo, repoId } = repository('process.exit(0);');
  const writer = worker({ files: { 'edited.txt': '新增' } });
  const reviewer = worker({ output: passReview });
  const id = task(repoId);
  await runApprovedTask(approve(id, [
    { ...item(writer, ['edited.txt']), requiredPaths: ['edited.txt'] },
    { ...item(reviewer, []), kind: 'verify', acceptance: '检查最终文件内容' },
  ]));
  const completed = done(id, repo);
  const [, result] = store.listSubtasks(id);
  assert.equal(reviewer.calls().length, 2);
  assert.equal(reviewer.calls()[1].head, completed.mergeCommit);
  assert.equal(result.checkedTree, git(repo, 'rev-parse', 'main^{tree}'));
});

for (const row of [
  { label: '开发无文件改动', work: {}, owned: ['a.txt'], required: [], reason: /没有实际文件变更/ },
  { label: '开发遗漏必改文件', work: { files: { 'a.txt': '变更' } }, owned: ['a.txt', 'b.txt'], required: ['b.txt'], reason: /缺少要求变更/ },
  { label: '只读节点写入', work: { files: { 'a.txt': '越界' }, output: passReview }, owned: [], required: [], reason: /工作树|工作区|文件|修改|变更/ },
  { label: '只读节点写入忽略文件', work: { files: { 'ignored.tmp': '越界' }, output: passReview }, owned: [], required: [], reason: /工作区有未提交改动/ },
  { label: '只读节点缺少结论', work: { output: '执行完毕' }, owned: [], required: [], reason: /UNKNOWN/ },
]) {
  test(row.label + '时阻止自动发布', async () => {
    const { repo, repoId, base } = repository();
    if (row.label === '只读节点写入忽略文件') writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'ignored.tmp\n');
    const w = worker(row.work);
    const id = task(repoId);
    await runApprovedTask(approve(id, [{ ...item(w, row.owned), requiredPaths: row.required }]));
    paused(id);
    const [site] = store.listSubtasks(id);
    assert.match(site.errorMessage!, row.reason);
    assert.equal(git(repo, 'rev-parse', 'main'), base);
    assert.ok(site.worktreePath && existsSync(site.worktreePath));
  });
}

test('审批后清空仓库验收命令不会跳过已批准的验证', async () => {
  const { repo, repoId, base } = repository('process.exit(1);');
  const w = worker({ files: { 'result.txt': '交付内容' } });
  const id = task(repoId);
  const approved = approve(id, [item(w, ['result.txt'])]);
  store.updateRepo(repoId, { verifyCommand: '' });
  await runApprovedTask(approved);
  assert.match(paused(id).summaryReport, /退出码 1/);
  const stages = db.prepare('SELECT stage, evidence FROM delivery_evidence WHERE task_id = ? ORDER BY id').all(id);
  assert.ok(stages.some((entry) => entry.stage === 'approval'));
  assert.ok(stages.some((entry) => entry.stage === 'checkpoint'));
  const command = JSON.parse(String(stages.find((entry) => entry.stage === 'command')?.evidence));
  assert.equal(command.exitCode, 1);
  assert.equal(command.verifyCommand, 'node verify.cjs');
  const blocked = JSON.parse(String(stages.find((entry) => entry.stage === 'blocked')?.evidence));
  assert.equal(git(repo, 'rev-parse', blocked.retained), command.candidateSha);
  assert.equal(git(repo, 'rev-parse', 'main'), base);
});

function done(id: string, repo: string) {
  const record = store.getTask(id)!;
  assert.equal(record.status, 'DONE', record.summaryReport);
  assert.equal(record.mergeCommit, git(repo, 'rev-parse', 'main'));
  assert.ok(record.summaryReport.includes(record.mergeCommit!));
  return record;
}

function paused(id: string) {
  const record = store.getTask(id)!;
  assert.equal(record.status, 'PAUSED_ATTENTION', record.summaryReport);
  assert.equal(record.mergeCommit, null);
  assert.doesNotMatch(record.summaryReport, /已自动合并|# 验收报告/);
  return record;
}

test('识别历史分类摘要，普通失败详情中的数字和关键词不影响归类', () => {
  assert.equal(isQuotaOrRateLimitMessage('检测到额度耗尽，请手动转派其他 CLI'), true);
  const limited = classifyCliError('请求失败，HTTP 429');
  assert.equal(limited.category, 'RATE_LIMITED');
  assert.equal(isQuotaOrRateLimitMessage(limited.summary), true);
  assert.equal(isQuotaOrRateLimitMessage('任务执行返回非零退出码：第 429 行缺少 quota 字段'), false);
  assert.equal(isQuotaOrRateLimitMessage('任务执行返回非零退出码：断言文本“检测到额度耗尽”不符'), false);
  assert.equal(isQuotaOrRateLimitMessage(null), false);
});

test('额度耗尽暂停后通过原执行现场和会话手动恢复', async () => {
  const summary = '检测到额度耗尽';
  const { repo, repoId, base } = repository();
  const sessionId = 'quota-test-session';
  const output = '中断前已写入部分成果';
  const w = worker({ files: { 'partial.txt': output }, fail: '本次请求的服务额度耗尽', sessionId, output }, 'agy');
  const id = task(repoId);
  const approved = approve(id, [item(w, ['partial.txt', 'finish.txt'])]);
  await runApprovedTask(approved);

  const suspended = store.getTask(id)!;
  const [site] = store.listSubtasks(id);
  assert.equal(suspended.status, 'PAUSED_QUOTA', suspended.summaryReport);
  assert.equal(suspended.executionRunId, approved.executionRunId);
  assert.equal(suspended.mergeCommit, null);
  assert.ok(suspended.summaryReport.includes(summary));
  assert.match(suspended.summaryReport, /非代码问题，额度恢复后点恢复执行即可，现场已保留/);
  assert.equal(site.status, 'FAILED');
  assert.equal(site.errorMessage, summary);
  assert.equal(site.sessionId, sessionId);
  assert.equal(site.lastOutput, output);
  assert.ok(site.executionId);
  assert.ok(site.worktreePath);
  const [initial] = w.calls();
  assert.equal(w.calls().length, 1);
  assert.equal(path.resolve(site.worktreePath), path.resolve(initial.cwd));
  assert.equal(site.branchName, initial.branch);
  assert.equal(site.baseSha, base);
  assert.equal(initial.head, base);
  assert.equal(readFileSync(path.join(site.worktreePath, 'partial.txt'), 'utf8'), output);

  w.set({ files: { 'finish.txt': '恢复后的成果' } });
  resumeApprovedTask(id);
  await idle(id);

  const result = done(id, repo);
  const [completed] = store.listSubtasks(id);
  assert.equal(result.executionRunId, suspended.executionRunId);
  assert.equal(result.integrationBranch, suspended.integrationBranch);
  assert.equal(completed.status, 'DONE');
  assert.equal(completed.executionId, site.executionId);
  assert.equal(completed.baseSha, base);
  assert.equal(completed.sessionId, sessionId);
  const [, resumed] = w.calls();
  assert.equal(w.calls().length, 2);
  assert.equal(resumed.cwd, initial.cwd);
  assert.equal(resumed.branch, initial.branch);
  assert.equal(resumed.head, base);
  const sessionFlag = resumed.args.indexOf('--conversation');
  assert.ok(sessionFlag >= 0);
  assert.equal(resumed.args[sessionFlag + 1], sessionId);
  assert.equal(git(repo, 'show', 'main:partial.txt'), output);
  assert.equal(git(repo, 'show', 'main:finish.txt'), '恢复后的成果');
});

test('同波额度耗尽和编译失败进入人工处理并列出两项原因', async () => {
  const { repo, repoId, base } = repository();
  const limited = worker({ fail: '本次请求的服务额度耗尽' });
  const compileError = '编译失败：类型检查未通过';
  const compiler = worker({ fail: compileError });
  const id = task(repoId);
  await runApprovedTask(approve(id, [item(limited, ['limited.txt']), item(compiler, ['compile.txt'])]));

  const result = paused(id);
  const [limitedSite, compileSite] = store.listSubtasks(id);
  assert.equal(limitedSite.status, 'FAILED');
  assert.equal(compileSite.status, 'FAILED');
  assert.equal(limitedSite.errorMessage, '检测到额度耗尽');
  assert.equal(compileSite.errorMessage, '任务执行返回非零退出码：' + compileError);
  assert.ok(result.summaryReport.includes(limitedSite.errorMessage));
  assert.ok(result.summaryReport.includes(compileSite.errorMessage));
  assert.equal(git(repo, 'rev-parse', 'main'), base);
});

for (const operation of ['重置重做', '删除重建']) {
  test(operation + '隔离上一轮工作树、基线与文件', async () => {
    const { repo, repoId } = repository();
    const first = worker({ committed: { 'old.txt': '旧文件' } });
    const interrupted = worker({ files: { 'dirty.txt': '未提交' }, fail: true });
    const second = worker({ files: { 'new.txt': '新文件' } });
    const id = task(repoId);
    await runApprovedTask(approve(id, [item(first, ['old.txt']), item(interrupted, ['dirty.txt'], 2)]));
    const old = paused(id);
    const [site, pausedSite] = store.listSubtasks(id);
    assert.equal(site.status, 'DONE');
    assert.equal(git(repo, 'show', old.integrationBranch + ':old.txt'), '旧文件');
    assert.equal(git(repo, 'ls-tree', '--name-only', 'main', '--', 'old.txt'), '');
    assert.ok(existsSync(path.join(pausedSite.worktreePath!, 'dirty.txt')));
    const expected = { expectedStatus: old.status, expectedVersion: old.proposalVersion };
    const previous = operation === '重置重做'
      ? store.resetProposal(id, expected).previous : store.deleteTaskWithResources(id, expected)!;
    await cleanupPreviousExecution(previous);
    const target = operation === '重置重做' ? id : task(repoId);
    if (operation === '删除重建') assert.notEqual(target, id);
    git(repo, 'checkout', 'main');
    git(repo, 'commit', '--allow-empty', '-m', '新一轮基线');
    const base = git(repo, 'rev-parse', 'main');
    await runApprovedTask(approve(target, [item(second, ['new.txt'])]));
    const current = done(target, repo);
    const [newSite] = store.listSubtasks(target);
    assert.notEqual(current.executionRunId, old.executionRunId);
    assert.notEqual(current.integrationBranch, old.integrationBranch);
    assert.notEqual(site.executionId, newSite.executionId);
    assert.notEqual(site.branchName, newSite.branchName);
    assert.notEqual(second.calls()[0].cwd, first.calls()[0].cwd);
    assert.equal(newSite.baseSha, base);
    assert.equal(second.calls()[0].head, base);
    assert.deepEqual(git(repo, 'ls-tree', '--name-only', 'main').split('\n'), ['common.txt', 'new.txt']);
    assert.match(current.summaryReport, /未配置/);
  });
}

test('中断后的重试与交接沿用同一基线并保存跨自提交、暂存和未跟踪文件的完整差异', async () => {
  const { repo, repoId, base } = repository();
  const release = path.join(root, 'release-worker');
  const first = worker({ holdUntil: release, committed: { 'a.txt': '中断前已提交' }, fail: true });
  const second = worker({ staged: { 'b.txt': '接手后暂存' }, files: { 'c.txt': '宿主代交' } });
  const id = task(repoId);
  const approved = approve(id, [item(first, ['a.txt', 'b.txt', 'c.txt'])]);
  const running = runApprovedTask(approved);
  try {
    await until(() => first.calls().length > 0 || !hasActiveExecution(id), '首次派发凭据');
    const [started] = store.listSubtasks(id);
    assert.equal(store.getTask(id)!.executionRunId, approved.executionRunId);
    assert.ok(started.executionId);
    assert.equal(started.status, 'RUNNING');
    assert.equal(started.baseSha, base);
    assert.equal(started.baseSha, first.calls()[0].head);
    assert.equal(started.branchName, first.calls()[0].branch);
    assert.equal(path.resolve(started.worktreePath!), path.resolve(first.calls()[0].cwd));
  } finally {
    writeFileSync(release, '');
    await running;
  }
  const before = paused(id);
  const [site] = store.listSubtasks(id);
  assert.equal(site.baseSha, base);
  assert.equal(path.resolve(site.worktreePath!), path.resolve(first.calls()[0].cwd));
  assert.equal(site.branchName, first.calls()[0].branch);
  first.set({ fail: true });
  resumeApprovedTask(id);
  await idle(id);
  paused(id);
  const [resumed] = store.listSubtasks(id);
  assert.equal(resumed.executionId, site.executionId);
  assert.equal(resumed.worktreePath, site.worktreePath);
  assert.equal(resumed.baseSha, base);
  assert.equal(first.calls().length, 2);
  assert.notEqual(first.calls()[1].head, base);
  await dispatchSupervisorAction(id, { type: 'reassign_subtask', subtaskId: site.id, targetWorkerId: second.id });
  await idle(id);
  const result = done(id, repo);
  const [reviewed] = store.listSubtasks(id);
  assert.equal(before.executionRunId, result.executionRunId);
  assert.equal(reviewed.executionId, site.executionId);
  assert.equal(reviewed.baseSha, base);
  assert.equal(reviewed.branchName, site.branchName);
  assert.equal(second.calls()[0].cwd, first.calls()[0].cwd);
  const expected = await reviewCommit(repo, base, reviewed.reviewedSha!, reviewed.ownedPaths);
  assert.deepEqual(expected.changedFiles, ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(reviewed.diffText, expected.diffText);
  git(repo, 'merge-base', '--is-ancestor', reviewed.reviewedSha!, 'main');
});

test('自提交越界同时留下合法改动仍阻断整个子任务集成', async () => {
  const { repo, repoId, base } = repository();
  const w = worker({ committed: { 'outside.txt': '自行提交的越界成果' }, files: { 'allowed.txt': '合法成果' } });
  const id = task(repoId);
  await runApprovedTask(approve(id, [item(w, ['allowed.txt'])]));
  const result = paused(id);
  const [failed] = store.listSubtasks(id);
  assert.equal(failed.status, 'FAILED');
  assert.match(failed.errorMessage!, /outside\.txt/);
  assert.equal(failed.reviewedSha, null);
  assert.equal(git(repo, 'rev-parse', result.integrationBranch!), base);
  assert.equal(git(repo, 'rev-parse', 'main'), base);
});

test('派工校准已跟踪文件大小写，自动返工后只发布审查通过的文件树', async () => {
  const { repo, repoId, base } = repository();
  git(repo, 'config', 'core.ignorecase', 'true');
  const w = worker({
    committed: { 'outside.txt': '需要保留在原始历史的越界内容' },
    files: { 'common.txt': '合法成果' },
    repair: { remove: ['outside.txt'] },
  });
  const id = task(repoId);
  await runApprovedTask(approve(id, [{ ...item(w, ['Common.txt']), maxRetries: 1 }]));

  done(id, repo);
  const [first, retry] = w.calls();
  assert.equal(w.calls().length, 2);
  assert.ok(first.prompt.includes('只允许修改以下路径范围内的文件：common.txt'));
  assert.match(retry.prompt, /本轮自动返工[\s\S]*\["outside\.txt"\]/);
  assert.equal(first.cwd, retry.cwd);
  const [finished] = store.listSubtasks(id);
  assert.equal(finished.retryCount, 1);
  assert.deepEqual(finished.ownedPaths, ['Common.txt']);
  assert.equal(git(repo, 'rev-parse', `${finished.reviewedSha}^`), base);
  assert.equal(git(repo, 'show', 'main:common.txt'), '合法成果');
  assert.equal(git(repo, 'log', '--format=%h', 'main', '--', 'outside.txt'), '');
  assert.equal(git(repo, 'show', `refs/agent-hub/scope-repair/${retry.head}:outside.txt`), '需要保留在原始历史的越界内容');
});

for (const { reason, maxRetries, repairedContent } of [
  { reason: '耗尽返工次数', maxRetries: 1, repairedContent: '改动有变化但仍越界' },
  { reason: '重复同一棵越界文件树', maxRetries: 5, repairedContent: '持续越界' },
]) {
  test(`自动返工${reason}后停止，保留现场和目标分支`, async () => {
    const { repo, repoId, base } = repository();
    const w = worker({
      files: { 'outside.txt': '持续越界' },
      repair: { files: { 'outside.txt': repairedContent }, emptyCommit: maxRetries > 1 },
    });
    const id = task(repoId);
    await runApprovedTask(approve(id, [{ ...item(w, ['common.txt']), maxRetries }]));

    paused(id);
    const [failed] = store.listSubtasks(id);
    assert.equal(w.calls().length, 2);
    assert.equal(failed.retryCount, 1);
    assert.equal(failed.reviewedSha, null);
    assert.match(failed.errorMessage!, /outside\.txt/);
    assert.equal(git(repo, 'rev-parse', 'main'), base);
  });
}

test('暂停记录误指向另一个真实仓库时阻止派发并保留该目录', async () => {
  const target = repository();
  const other = repository();
  const w = worker({ fail: true });
  const id = task(target.repoId);
  await runApprovedTask(approve(id, [item(w, ['allowed.txt'])]));
  paused(id);
  const [site] = store.listSubtasks(id);
  db.prepare('UPDATE subtasks SET worktree_path = ? WHERE id = ?').run(other.repo, site.id);
  w.set({ files: { 'allowed.txt': '本应在任务现场执行' } });
  resumeApprovedTask(id);
  await idle(id);
  paused(id);
  assert.equal(w.calls().length, 1);
  assert.equal(git(other.repo, 'status', '--porcelain'), '');
  assert.equal(git(other.repo, 'rev-parse', 'HEAD'), other.base);
  assert.equal(git(target.repo, 'rev-parse', 'main'), target.base);
});

test('同波另一工人暂停期间分支继续推进，恢复后只合入审查过的 SHA', async () => {
  const { repo, repoId } = repository();
  const first = worker({ files: { 'first.txt': '已审查' } });
  const second = worker({ fail: true });
  const id = task(repoId);
  await runApprovedTask(approve(id, [item(first, ['first.txt']), item(second, ['second.txt'])]));
  paused(id);
  const [reviewed] = store.listSubtasks(id);
  assert.equal(reviewed.status, 'DONE');
  const cwd = reviewed.worktreePath!;
  writeFileSync(path.join(cwd, 'late.txt'), '审查后追加');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', '审查后的外部提交');
  const later = git(cwd, 'rev-parse', 'HEAD');
  assert.notEqual(later, reviewed.reviewedSha);
  second.set({ files: { 'second.txt': '第二项成果' } });
  resumeApprovedTask(id);
  await idle(id);
  done(id, repo);
  assert.equal(first.calls().length, 1);
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), later);
  assert.equal(git(repo, 'rev-parse', reviewed.branchName!), later);
  assert.equal(store.listSubtasks(id)[0].reviewedSha, reviewed.reviewedSha);
  git(repo, 'merge-base', '--is-ancestor', reviewed.reviewedSha!, 'main');
  assert.deepEqual(git(repo, 'ls-tree', '--name-only', 'main').split('\n'), ['common.txt', 'first.txt', 'second.txt']);
});

test('已审查但尚未集成的子任务交接，保留现场并撤销旧审查直至重新审查', async () => {
  const { repo, repoId, base } = repository();
  const first = worker({ files: { 'original.txt': '首次成果' } });
  const blocked = worker({ fail: true });
  const release = path.join(root, 'release-handoff');
  const replacement = worker({ holdUntil: release, files: { 'extra.txt': '接手补充' } });
  const id = task(repoId);
  await runApprovedTask(approve(id, [
    item(first, ['original.txt', 'extra.txt']), item(blocked, ['other.txt']),
  ]));
  const before = paused(id);
  const [old] = store.listSubtasks(id);
  assert.equal(git(repo, 'rev-parse', before.integrationBranch!), base);
  assert.equal(old.status, 'DONE');
  assert.ok(old.reviewedSha && old.worktreePath);
  await dispatchSupervisorAction(id, {
    type: 'reassign_subtask', subtaskId: old.id, targetWorkerId: replacement.id, instruction: '补充交付',
  });
  try {
    await until(() => replacement.calls().length > 0 || !hasActiveExecution(id), '接手未集成现场');
    const pending = store.getSubtask(old.id)!;
    assert.equal(pending.status, 'RUNNING');
    assert.equal(pending.baseSha, base);
    assert.equal(pending.branchName, old.branchName);
    assert.equal(pending.worktreePath, old.worktreePath);
    assert.equal(pending.executionId, old.executionId);
    assert.equal(pending.reviewedSha, null);
    assert.equal(pending.diffText, '');
    assert.equal(replacement.calls()[0].head, old.reviewedSha);
    assert.equal(git(repo, 'rev-parse', before.integrationBranch!), base);
  } finally {
    writeFileSync(release, '');
    await idle(id);
  }
  assert.equal(paused(id).executionRunId, before.executionRunId);
  const redone = store.getSubtask(old.id)!;
  assert.notEqual(redone.reviewedSha, old.reviewedSha);
  const review = await reviewCommit(repo, base, redone.reviewedSha!, redone.ownedPaths);
  assert.deepEqual(review.changedFiles, ['extra.txt', 'original.txt']);
  assert.equal(redone.diffText, review.diffText);
  blocked.set({ files: { 'other.txt': '完成剩余工作' } });
  resumeApprovedTask(id);
  await idle(id);
  done(id, repo);
  git(repo, 'merge-base', '--is-ancestor', redone.reviewedSha!, 'main');
  assert.equal(git(repo, 'show', 'main:original.txt'), '首次成果');
  assert.equal(git(repo, 'show', 'main:extra.txt'), '接手补充');
});

test('已集成子任务在本轮返工时新建现场，完成后再次返工从当前目标开启新轮次', async () => {
  const { repo, repoId } = repository();
  const first = worker({ files: { 'first.txt': '首版' } });
  const next = worker({ fail: true });
  const id = task(repoId);
  await runApprovedTask(approve(id, [item(first, ['first.txt']), item(next, ['next.txt'], 2)]));
  const old = paused(id);
  const [prior] = store.listSubtasks(id);
  const merged = git(repo, 'rev-parse', old.integrationBranch!);
  git(repo, 'merge-base', '--is-ancestor', prior.reviewedSha!, merged);
  assert.equal(prior.worktreePath, null);

  first.set({ files: { 'first.txt': '改版' } });
  next.set({ files: { 'next.txt': '第二波' } });
  await dispatchSupervisorAction(id, { type: 'rework_subtask', subtaskId: prior.id, instruction: '更新首版' });
  await idle(id);
  if (store.getTask(id)!.status === 'PAUSED_ATTENTION') {
    resumeApprovedTask(id);
    await idle(id);
  }
  const finished = done(id, repo);
  const [redone, retained] = store.listSubtasks(id);
  assert.equal(old.executionRunId, finished.executionRunId);
  assert.notEqual(redone.executionId, prior.executionId);
  assert.notEqual(redone.branchName, prior.branchName);
  assert.equal(redone.baseSha, merged);
  assert.notEqual(first.calls()[0].cwd, first.calls()[1].cwd);
  assert.equal(git(repo, 'show', 'main:first.txt'), '改版');
  const nextCalls = next.calls().length;

  first.set({ files: { 'first.txt': '重开版' } });
  next.set({ files: { 'next.txt': '第二波复核' } });
  await dispatchSupervisorAction(id, { type: 'rework_subtask', subtaskId: prior.id, instruction: '从已验收版本继续' });
  await idle(id);
  const reopened = done(id, repo);
  const [latest, other] = store.listSubtasks(id);
  assert.notEqual(reopened.executionRunId, finished.executionRunId);
  assert.notEqual(reopened.integrationBranch, finished.integrationBranch);
  assert.equal(latest.baseSha, finished.mergeCommit);
  assert.notEqual(latest.executionId, redone.executionId);
  assert.notEqual(first.calls()[2].cwd, first.calls()[1].cwd);
  assert.equal(next.calls().length, nextCalls + 1);
  assert.notEqual(other.executionId, retained.executionId);
  assert.notEqual(other.reviewedSha, retained.reviewedSha);
  assert.equal(git(repo, 'show', other.baseSha + ':first.txt'), '重开版');
  assert.equal(git(repo, 'show', retained.baseSha + ':first.txt'), '改版');
  assert.equal(git(repo, 'show', 'main:first.txt'), '重开版');
  assert.equal(git(repo, 'show', 'main:next.txt'), '第二波复核');
});

test('子任务冲突先拒绝越界解决，再按目标父提交复核成功的解决内容', async () => {
  const { repo, repoId, base } = repository();
  const first = worker({ files: { 'common.txt': '甲\n', 'first-only.txt': '目标已有' } });
  const second = worker({ files: { 'common.txt': '乙\n', 'second-only.txt': '乙的成果' } });
  const resolver = worker({ files: { 'common.txt': '甲乙\n', 'illegal.txt': '解冲突时夹带' } });
  const id = task(repoId);
  await runApprovedTask(approve(id, [
    item(first, ['common.txt', 'first-only.txt']), item(second, ['common.txt', 'second-only.txt']),
  ]));
  const blocked = paused(id);
  const [firstSite, source] = store.listSubtasks(id);
  assert.equal(blocked.conflictInfo?.sourceBranch, source.branchName);
  const targetParent = git(repo, 'rev-parse', blocked.integrationBranch!);
  assert.equal(git(repo, 'show', targetParent + ':first-only.txt'), '目标已有');
  const release = await requestWorkerSlot(resolver.id, () => 1).ready;
  const rejected = assert.rejects(resolveConflictWithCli(id, resolver.id), /illegal\.txt/);
  try {
    await until(() => store.listLogs(id).some((entry) => entry.message.includes('解冲突已排队')) || !hasActiveExecution(id), '解冲突等待名额');
    assert.equal(resolver.calls().length, 0);
  } finally {
    release();
  }
  await rejected;
  assert.equal(git(repo, 'rev-parse', 'main'), base);
  assert.equal(git(repo, 'rev-parse', blocked.integrationBranch!), targetParent);
  assert.equal(store.getSubtask(source.id)!.reviewedSha, source.reviewedSha);
  assert.deepEqual(paused(id).conflictInfo, blocked.conflictInfo);

  resolver.set({ files: { 'common.txt': '甲乙\n' } });
  await resolveConflictWithCli(id, resolver.id);
  done(id, repo);
  const final = store.getSubtask(source.id)!;
  assert.notEqual(final.reviewedSha, source.reviewedSha);
  assert.equal(final.baseSha, source.baseSha);
  assert.equal(store.getSubtask(firstSite.id)!.reviewedSha, firstSite.reviewedSha);
  const expected = await reviewCommit(repo, targetParent, final.reviewedSha!, source.ownedPaths);
  assert.deepEqual(expected.changedFiles, ['common.txt', 'second-only.txt']);
  assert.equal(final.diffText, expected.diffText);
  assert.match(final.diffText, /甲乙/);
  assert.doesNotMatch(final.diffText, /first-only/);
  git(repo, 'merge-base', '--is-ancestor', final.reviewedSha!, 'main');
  assert.equal(git(repo, 'show', 'main:common.txt'), '甲乙');
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/agent-hub/conflict-reviews/'), '');
});

test('最终文本冲突拒绝解冲突工人夹带其他改动，恢复后只发布通过校验的候选', async () => {
  const verified = path.join(root, 'resolved-sha');
  const { repo, repoId } = repository(`
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
if (fs.readFileSync('common.txt', 'utf8') !== '已协调\\n') process.exit(1);
fs.writeFileSync(${JSON.stringify(verified)}, execFileSync('git', ['rev-parse', 'HEAD']));
`);
  const release = path.join(root, 'release-conflict');
  const w = worker({ holdUntil: release, files: { 'common.txt': '工人版本\n', 'owned.txt': '合法成果' } });
  const resolver = worker({ files: { 'common.txt': '已协调\n', 'unrelated.txt': '解冲突时夹带' } });
  const id = task(repoId);
  const running = runApprovedTask(approve(id, [item(w, ['common.txt', 'owned.txt'])]));
  let external = '';
  try {
    await until(() => w.calls().length > 0 || !hasActiveExecution(id), '等待工人执行并推进目标');
    let writer = repo;
    if (git(repo, 'branch', '--show-current') !== 'main') {
      writer = path.join(root, 'writer-' + id);
      git(repo, 'worktree', 'add', writer, 'main');
    }
    writeFileSync(path.join(writer, 'common.txt'), '外部版本\n');
    writeFileSync(path.join(writer, 'unrelated.txt'), '外部独立成果');
    git(writer, 'add', 'common.txt', 'unrelated.txt');
    git(writer, 'commit', '-m', '执行中更新目标');
    external = git(writer, 'rev-parse', 'HEAD');
  } finally {
    writeFileSync(release, '');
    await running;
  }
  const before = paused(id);
  assert.equal(before.conflictInfo?.sourceBranch, before.integrationBranch);
  assert.equal(before.conflictInfo?.targetBranch, 'main');
  assert.deepEqual(before.conflictInfo?.conflictFiles, ['common.txt']);
  const original = git(repo, 'rev-parse', before.integrationBranch!);
  await assert.rejects(resolveConflictWithCli(id, resolver.id), /unrelated\.txt|非冲突/);
  assert.deepEqual(paused(id).conflictInfo, before.conflictInfo);
  assert.equal(git(repo, 'rev-parse', 'main'), external);
  assert.equal(git(repo, 'rev-parse', before.integrationBranch!), original);
  assert.equal(existsSync(verified), false);
  resolver.set({ files: { 'common.txt': '已协调\n' } });
  await resolveConflictWithCli(id, resolver.id);
  assert.equal(done(id, repo).mergeCommit, readFileSync(verified, 'utf8').trim());
  assert.equal(git(repo, 'show', 'main:unrelated.txt'), '外部独立成果');
  assert.equal(git(repo, 'show', 'main:owned.txt'), '合法成果');
  assert.equal(git(repo, 'show', 'main:common.txt'), '已协调');
});

for (const scenario of ['改写跟踪文件', '暂存跟踪文件', '生成产物后校验失败']) {
  test('最终验收：' + scenario, async () => {
    const trace = mkdtempSync(path.join(root, 'verify-'));
    const callsFile = path.join(trace, 'calls.jsonl');
    const readyFile = path.join(trace, 'ready');
    const { repo, repoId, base } = repository(`
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({
  cwd: git('rev-parse', '--show-toplevel'), sha: git('rev-parse', 'HEAD'),
}) + '\\n');
fs.writeFileSync('verify.tmp', '校验产物');
switch (${JSON.stringify(scenario)}) {
  case '改写跟踪文件':
    fs.writeFileSync('common.txt', '校验修改');
    break;
  case '暂存跟踪文件': {
    const original = fs.readFileSync('common.txt');
    fs.writeFileSync('common.txt', '校验暂存');
    git('add', 'common.txt');
    fs.writeFileSync('common.txt', original);
    break;
  }
  case '生成产物后校验失败':
    if (!fs.existsSync(${JSON.stringify(readyFile)})) {
      process.stderr.write('模拟校验条件未满足');
      process.exitCode = 17;
    }
}
`);
    const w = worker({ files: { 'release.txt': '已审查交付' } });
    const id = task(repoId);
    const calls = (): { cwd: string; sha: string }[] =>
      readFileSync(callsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const registered = (cwd: string) => git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0').includes(`worktree ${cwd}`);
    function assertCleaned(cwd: string) {
      assert.equal(existsSync(cwd), false);
      assert.equal(registered(cwd), false);
    }
    await runApprovedTask(approve(id, [item(w, ['release.txt'])]));
    const firstCalls = calls();
    assert.equal(firstCalls.length, 1);
    const [first] = firstCalls;
    const result = paused(id);
    assert.equal(git(repo, 'rev-parse', 'main'), base);
    if (scenario === '生成产物后校验失败') {
      assert.match(result.summaryReport, /模拟校验条件未满足/);
      assertCleaned(first.cwd);
      writeFileSync(readyFile, '校验条件已修复');
      resumeApprovedTask(id);
      await idle(id);
      const allCalls = calls();
      assert.equal(allCalls.length, 2);
      assert.notEqual(allCalls[1].cwd, first.cwd);
      const published = allCalls[1];
      assert.equal(done(id, repo).mergeCommit, published.sha);
      assert.equal(git(repo, 'show', 'main:release.txt'), '已审查交付');
      assert.equal(git(repo, 'ls-tree', '--name-only', 'main', '--', 'verify.tmp'), '');
      assert.equal(existsSync(path.join(repo, 'verify.tmp')), false);
      assertCleaned(published.cwd);
      assert.equal(w.calls().length, 1);
    } else {
      assert.match(result.summaryReport, scenario === '改写跟踪文件' ? /工作区的跟踪内容/ : /暂存区的跟踪内容/);
      assert.equal(registered(first.cwd), true);
      assert.equal(git(first.cwd, 'rev-parse', 'HEAD'), first.sha);
      assert.equal(readFileSync(path.join(first.cwd, 'verify.tmp'), 'utf8'), '校验产物');
      if (scenario === '改写跟踪文件') {
        assert.equal(readFileSync(path.join(first.cwd, 'common.txt'), 'utf8'), '校验修改');
        assert.equal(git(first.cwd, 'show', ':common.txt'), '初始');
      } else {
        assert.equal(readFileSync(path.join(first.cwd, 'common.txt'), 'utf8'), '初始\n');
        assert.equal(git(first.cwd, 'show', ':common.txt'), '校验暂存');
      }
    }
  });
}

// 校验进程先记录候选提交，再等待测试释放对应轮次。文件内容独立，组合校验失败不依赖文本冲突。
function verifier(holdEvery: boolean, rejectCombination: boolean) {
  const dir = mkdtempSync(path.join(root, 'barrier-'));
  const trace = path.join(dir, 'verified.jsonl');
  const source = `
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const barrier = ${JSON.stringify(dir)};
const trace = path.join(barrier, 'verified.jsonl');
const attempt = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\\n').length + 1 : 1;
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const both = fs.existsSync('release.txt') && fs.existsSync('external.txt');
fs.appendFileSync(trace, JSON.stringify({ sha, both }) + '\\n');
const gate = path.join(barrier, 'release-' + attempt);
const end = Date.now() + 180000;
const timer = setInterval(() => {
  if (Date.now() >= end) process.exit(9);
  if ((attempt === 1 || ${holdEvery}) && !fs.existsSync(gate)) return;
  clearInterval(timer);
  if (both && ${rejectCombination}) {
    process.stderr.write('两个独立文件不能同时发布');
    process.exitCode = 8;
  }
}, 20);
`;
  return {
    source,
    release: (attempt: number) => writeFileSync(path.join(dir, 'release-' + attempt), ''),
    calls: (): { sha: string; both: boolean }[] => existsSync(trace)
      ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [],
  };
}

for (const scenario of ['重新校验通过', '组合校验失败', '连续漂移超限']) {
  test('验收期间目标推进：' + scenario, async () => {
    const exhaustion = scenario === '连续漂移超限';
    const gate = verifier(exhaustion, scenario === '组合校验失败');
    const { repo, repoId, base } = repository(gate.source);
    const w = worker({ files: { 'release.txt': '受审成果' } });
    const id = task(repoId);
    const running = runApprovedTask(approve(id, [item(w, ['release.txt'])]));
    let latest = base;
    let writer = repo;
    let moves = 0;
    try {
      for (let attempt = 1; attempt <= (exhaustion ? 6 : 1); attempt++) {
        await until(() => gate.calls().length >= attempt || !hasActiveExecution(id), '校验屏障 ' + attempt);
        if (gate.calls().length < attempt) break;
        assert.equal(store.getTask(id)!.status, 'VERIFYING');
        assert.equal(store.getTask(id)!.mergeCommit, null);
        assert.equal(git(repo, 'rev-parse', 'main'), latest);
        if (attempt === 1 && git(repo, 'branch', '--show-current') !== 'main') {
          writer = path.join(root, 'writer-' + id);
          git(repo, 'worktree', 'add', writer, 'main');
        }
        writeFileSync(path.join(writer, 'external.txt'), '外部提交 ' + attempt);
        git(writer, 'add', 'external.txt');
        git(writer, 'commit', '-m', '验收期间推进目标');
        latest = git(writer, 'rev-parse', 'HEAD');
        moves++;
        gate.release(attempt);
      }
    } finally {
      // 即使屏障断言失败，也让已启动的验收进程正常退场。
      for (let attempt = 1; attempt <= 8; attempt++) gate.release(attempt);
      await running;
    }
    const calls = gate.calls();
    assert.ok(moves >= 1, store.getTask(id)!.summaryReport);
    assert.equal(calls[0].both, false);
    assert.ok(calls.length >= 2);
    assert.equal(calls[1].both, true);
    assert.notEqual(calls[0].sha, calls[1].sha);
    assert.equal(w.calls().length, 1);
    if (scenario === '重新校验通过') {
      const result = done(id, repo);
      assert.equal(result.mergeCommit, calls.at(-1)!.sha);
      assert.match(result.summaryReport, /✅/);
      git(repo, 'merge-base', '--is-ancestor', latest, 'main');
    } else {
      const result = paused(id);
      assert.equal(git(repo, 'rev-parse', 'main'), latest);
      assert.equal(git(repo, 'ls-tree', '--name-only', 'main', '--', 'release.txt'), '');
      assert.equal(store.listSubtasks(id)[0].status, 'DONE');
      assert.ok(result.integrationBranch);
      if (exhaustion) {
        assert.ok(moves < 6, '连续漂移须有重试上限');
        assert.equal(calls.length, moves);
      } else {
        assert.match(result.summaryReport, /两个独立文件不能同时发布/);
      }
    }
  });
}
