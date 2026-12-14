import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

const testRoot = mkdtempSync(path.join(os.tmpdir(), 'agent-hub-git-execution-'));
const mergeWorktreesRoot = path.join(testRoot, 'worktrees');
const previousEnv = {
  AGENT_HUB_DATA_DIR: process.env.AGENT_HUB_DATA_DIR,
  AGENT_HUB_WORKTREES_DIR: process.env.AGENT_HUB_WORKTREES_DIR,
};
process.env.AGENT_HUB_DATA_DIR = path.join(testRoot, 'data');
process.env.AGENT_HUB_WORKTREES_DIR = mergeWorktreesRoot;
const operations = await import('../src/git.js');
const { db } = await import('../src/db.js');

after(() => {
  db.close();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(testRoot, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(cwd: string, name: string, content: string) {
  const file = path.join(cwd, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

function commit(cwd: string, message: string): string {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function repository(t: TestContext, seed: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-hub-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const worktreesRoot = path.join(root, 'worktrees');
  mkdirSync(repo);
  mkdirSync(worktreesRoot);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', '测试工人');
  git(repo, 'config', 'user.email', 'git-test@example.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'config', 'commit.gpgsign', 'false');
  for (const [name, value] of Object.entries({ 'base.txt': '基线\n', ...seed })) write(repo, name, value);
  const base = commit(repo, '启动基线');
  return { root, repo, worktreesRoot, base };
}

function roundScope(repoPath: string, worktreesRoot: string) {
  return { repoPath, worktreesRoot, taskId: 'T-015', roundId: operations.createRoundId() };
}

function mergeWorktreeEntries(workerBranch: string): string[] {
  const repoKey = workerBranch.split('/')[1];
  const directory = path.join(mergeWorktreesRoot, repoKey, 'merges');
  return existsSync(directory) ? readdirSync(directory) : [];
}

const subtask = 'T-015-S2';

test('首次建集成分支拒绝已漂移的获批基线，创建后中断可以按同轮凭据认领', async (t) => {
  const { repo, worktreesRoot, base } = repository(t);
  const scope = roundScope(repo, worktreesRoot);
  write(repo, '新文件.txt', '目标提交变化');
  const current = commit(repo, '推进目标');
  await assert.rejects(operations.createRoundIntegration(scope, 'main', { approvedBase: base }), /偏离获批基线/);
  const branch = await operations.createRoundIntegration(scope, 'main', { approvedBase: current });
  assert.deepEqual(await operations.createRoundIntegration(scope, 'main', { approvedBase: current }), branch);
  const site = await operations.createRoundWorktree(scope, subtask, current, true);
  assert.deepEqual(await operations.createRoundWorktree(scope, subtask, current, true), site);
  const owner = path.join(git(site.worktreePath, 'rev-parse', '--absolute-git-dir'), 'agent-hub-owner.json');
  unlinkSync(owner);
  await assert.rejects(operations.createRoundWorktree(scope, subtask, current, true));
  const creating = 'refs/agent-hub/creating/' + site.branchName;
  git(repo, 'update-ref', creating, current);
  assert.deepEqual(await operations.createRoundWorktree(scope, subtask, current, true), site);
  assert.ok(existsSync(owner));
  assert.equal(git(repo, 'for-each-ref', '--format=%(objectname)', creating), '');
  const otherId = 'T-015-S3';
  const halfBranch = site.branchName.replace(subtask, otherId);
  const halfPath = path.join(path.dirname(site.worktreePath), otherId);
  git(repo, 'update-ref', 'refs/agent-hub/creating/' + halfBranch, current);
  git(repo, 'branch', halfBranch, current);
  mkdirSync(halfPath);
  const partial = await operations.createRoundWorktree(scope, otherId, current, true);
  assert.equal(partial.worktreePath, halfPath);
  assert.equal(git(halfPath, 'branch', '--show-current'), halfBranch);
  write(site.worktreePath, '人工修改.txt', '不能认领');
  await assert.rejects(operations.createRoundWorktree(scope, subtask, current, true), /未提交/);
  assert.equal(readFileSync(path.join(site.worktreePath, '人工修改.txt'), 'utf8'), '不能认领');
});

test('调度器禁用 Git hooks，普通 Git 仍使用仓库配置', async (t) => {
  const { root, repo, worktreesRoot } = repository(t);
  const hooksPath = path.join(repo, '.git', 'observed-hooks').replaceAll(path.sep, '/');
  const hookLog = path.join(repo, '.git', 'hook.log');
  const hookNames = ['post-checkout', 'pre-commit', 'pre-merge-commit', 'post-merge', 'reference-transaction'];
  mkdirSync(hooksPath);
  for (const hookName of hookNames) {
    writeFileSync(path.join(hooksPath, hookName),
      `#!/bin/sh\nprintf '%s\\n' '${hookName}' >> "$(git rev-parse --path-format=absolute --git-common-dir)/hook.log"\n`,
      { encoding: 'utf8', mode: 0o755 });
  }
  const readHookLog = () => existsSync(hookLog) ? readFileSync(hookLog, 'utf8').trim().split(/\r?\n/) : [];
  git(repo, 'config', '--local', 'core.hooksPath', hooksPath);
  git(repo, 'switch', '-c', 'hook-probe');
  git(repo, 'commit', '--allow-empty', '-m', '验证提交钩子');
  git(repo, 'switch', 'main');
  git(repo, 'merge', '--no-ff', '--no-edit', 'hook-probe');
  const probe = path.join(root, '普通 Git 工作树');
  git(repo, 'worktree', 'add', '--detach', probe);
  git(repo, 'worktree', 'remove', '--', probe);
  const targetSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-c', 'conflicting');
  write(repo, 'base.txt', '并行修改\n');
  const conflictingSha = commit(repo, '制造待解决的冲突');
  git(repo, 'switch', 'main');
  assert.deepEqual([...new Set(readHookLog())].sort(), [...hookNames].sort());
  unlinkSync(hookLog);

  const scope = roundScope(repo, worktreesRoot);
  const integration = await operations.createRoundIntegration(scope, 'main');
  assert.equal(git(repo, 'rev-parse', `refs/agent-hub/bases/${integration.branchName}`), targetSha);
  assert.deepEqual(readHookLog(), []);
  const worker = await operations.createRoundWorktree(scope, subtask, integration.branchName);
  assert.equal(git(worker.worktreePath, 'branch', '--show-current'), worker.branchName);
  write(worker.worktreePath, 'base.txt', '工人修改\n');
  const shortSha = await operations.commitWorktreeChanges(worker.worktreePath, '保存工人修改');
  assert.equal(shortSha, git(worker.worktreePath, 'rev-parse', '--short', 'HEAD'));
  write(worker.worktreePath, '交付.txt', '已审查内容\n');
  const { reviewedSha } = await operations.finalizeWorktreeReview(worker.worktreePath, targetSha, ['base.txt', '交付.txt']);
  const mergedSha = await operations.mergeBranchInto(repo, worker.branchName, integration.branchName, reviewedSha);
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), targetSha);
  assert.equal(git(repo, 'rev-parse', `${integration.branchName}^2`), reviewedSha);

  const conflict = await operations.prepareConflictWorktree(repo, 'repo', scope.taskId, integration.branchName, 'conflicting', {
    roundId: scope.roundId, worktreesRoot,
  });
  assert.deepEqual(conflict.conflictFiles, ['base.txt']);
  write(conflict.worktreePath, 'base.txt', '已解决冲突\n');
  const resolvedSha = await operations.verifyConflictResolution(conflict);
  assert.equal(git(conflict.worktreePath, 'rev-list', '--parents', '-1', resolvedSha), `${resolvedSha} ${mergedSha} ${conflictingSha}`);
  await operations.advanceConflictSource(repo, integration.branchName, mergedSha, resolvedSha);
  assert.equal(git(repo, 'rev-parse', integration.branchName), resolvedSha);
  assert.equal(git(repo, 'show', `${integration.branchName}:base.txt`), '已解决冲突');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), targetSha);
  assert.equal((await operations.removeWorktree(repo, conflict.worktreePath, true, worktreesRoot)).removed, true);

  const { candidateSha } = await operations.publishCandidate(repo, {
    targetBranch: 'main', targetSha, integrationBranch: integration.branchName, integrationSha: resolvedSha, worktreesRoot,
  });
  assert.equal(git(repo, 'rev-parse', 'main'), candidateSha);
  assert.equal(git(repo, 'rev-parse', 'main^2'), resolvedSha);
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), candidateSha);
  assert.deepEqual(detachedCandidates(repo), []);
  assert.equal((await operations.cleanupRoundWorktree(scope, subtask, worker)).removed, true);
  assert.deepEqual(readHookLog(), []);
  assert.equal(git(repo, 'config', '--local', '--get', 'core.hooksPath'), hooksPath);
  git(repo, 'switch', 'hook-probe');
  assert.ok(readHookLog().includes('post-checkout'));
});

test('同轮恢复验证仓库、登记、路径、分支及持久化基线，新轮互相隔离', async (t) => {
  const { repo, worktreesRoot, base } = repository(t);
  const scope = roundScope(repo, worktreesRoot);
  const integration = await operations.createRoundIntegration(scope, 'main');
  const worker = await operations.createRoundWorktree(scope, subtask, integration.branchName);
  assert.equal(worker.baselineSha, base);
  assert.equal(integration.baselineSha, base);
  assert.ok(path.resolve(worker.worktreePath).startsWith(worktreesRoot + path.sep));
  await assert.rejects(operations.createRoundIntegration(scope, 'main'));
  await assert.rejects(operations.createRoundWorktree(scope, subtask, integration.branchName));
  write(worker.worktreePath, '提交.txt', '工人提交\n');
  const later = commit(worker.worktreePath, '工人自提交');
  write(worker.worktreePath, '未提交.txt', '恢复后继续\n');
  const resumed = await operations.resumeRoundWorktree(scope, subtask, worker);
  assert.equal(resumed.worktreePath, worker.worktreePath);
  assert.equal(readFileSync(path.join(worker.worktreePath, '未提交.txt'), 'utf8'), '恢复后继续\n');
  const otherRepo = repository(t).repo;
  await assert.rejects(operations.resumeRoundWorktree({ ...scope, repoPath: otherRepo }, subtask, worker));
  for (const forged of [
    { ...worker, baselineSha: later }, { ...worker, worktreePath: repo }, { ...worker, branchName: 'main' },
  ]) {
    await assert.rejects(operations.resumeRoundWorktree(scope, subtask, forged));
  }
  const next = roundScope(repo, worktreesRoot);
  const nextIntegration = await operations.createRoundIntegration(next, 'main');
  const nextWorker = await operations.createRoundWorktree(next, subtask, nextIntegration.branchName);
  assert.notEqual(nextWorker.worktreePath, worker.worktreePath);
  assert.notEqual(nextWorker.branchName, worker.branchName);
  assert.notEqual(nextIntegration.branchName, integration.branchName);
  await assert.rejects(operations.resumeRoundWorktree(next, subtask, worker));
  const cleaned = await operations.cleanupRoundWorktree(next, subtask, nextWorker);
  assert.equal(cleaned.removed, true);
  assert.equal(existsSync(nextWorker.worktreePath), false);
  assert.equal(git(repo, 'branch', '--list', nextWorker.branchName), '');
  write(nextWorker.worktreePath, '占用目录.txt', '已有内容\n');
  await assert.rejects(operations.createRoundWorktree(next, subtask, nextIntegration.branchName));
  assert.equal(readFileSync(path.join(nextWorker.worktreePath, '占用目录.txt'), 'utf8'), '已有内容\n');
  git(repo, 'switch', nextIntegration.branchName);
  const held = await operations.cleanupRoundIntegration(next, nextIntegration);
  assert.equal(held.removed, false);
  assert.ok(held.reason);
  assert.equal(git(repo, 'branch', '--show-current'), nextIntegration.branchName);
  git(repo, 'switch', 'main');
  assert.equal((await operations.cleanupRoundIntegration(next, nextIntegration)).removed, true);
  assert.equal(git(repo, 'branch', '--list', nextIntegration.branchName), '');
});

test('清理保留脏现场、陌生目录及在受管根外检出的分支', async (t) => {
  const { root, repo, worktreesRoot } = repository(t);
  const scope = roundScope(repo, worktreesRoot);
  const worker = await operations.createRoundWorktree(scope, subtask, 'main');
  write(worker.worktreePath, '手工记录.txt', '保留\n');
  const dirty = await operations.cleanupRoundWorktree(scope, subtask, worker);
  assert.equal(dirty.removed, false);
  assert.ok(dirty.reason);
  assert.equal(readFileSync(path.join(worker.worktreePath, '手工记录.txt'), 'utf8'), '保留\n');
  unlinkSync(path.join(worker.worktreePath, '手工记录.txt'));
  git(repo, 'worktree', 'remove', worker.worktreePath);
  await assert.rejects(operations.createRoundWorktree(scope, subtask, 'main'));
  const external = path.join(root, 'external');
  git(repo, 'worktree', 'add', external, worker.branchName);
  const checkedOut = await operations.cleanupRoundWorktree(scope, subtask, worker);
  assert.equal(checkedOut.removed, false);
  assert.ok(checkedOut.reason);
  assert.equal(git(external, 'branch', '--show-current'), worker.branchName);
  write(worker.worktreePath, '陌生文件.txt', '保留现场\n');
  const foreign = await operations.cleanupRoundWorktree(scope, subtask, worker);
  assert.equal(foreign.removed, false);
  assert.ok(foreign.reason);
  assert.equal(readFileSync(path.join(worker.worktreePath, '陌生文件.txt'), 'utf8'), '保留现场\n');
  await assert.rejects(operations.resumeRoundWorktree(scope, subtask, worker));
  await assert.rejects(operations.createRoundWorktree(scope, subtask, 'main'));
});

test('收口包含自提交、暂存、未暂存、删除、未跟踪及超过三万字符的完整差异', async (t) => {
  const { repo, worktreesRoot, base } = repository(t, { '目录/旧 文件.txt': '删除我\n' });
  const worker = await operations.createRoundWorktree(roundScope(repo, worktreesRoot), subtask, 'main');
  const tree = worker.worktreePath;
  write(tree, '目录/工人自提交.txt', '自提交内容\n');
  commit(tree, '工人先提交部分修改');
  write(tree, '目录/已 暂存.txt', '暂存内容\n');
  git(tree, 'add', '目录/已 暂存.txt');
  write(tree, '目录/已 暂存.txt', '暂存内容\n后续编辑\n');
  unlinkSync(path.join(tree, '目录/旧 文件.txt'));
  const longText = Array.from({ length: 2000 }, (_, i) => '连续完整的审查内容0123456789 - ' + i).join('\n');
  write(tree, '目录/ 长 文.txt', longText + '\n完整差异末行\n');
  const review = await operations.finalizeWorktreeReview(tree, base, ['目录/**']);
  const expected = ['目录/工人自提交.txt', '目录/已 暂存.txt', '目录/旧 文件.txt', '目录/ 长 文.txt'];
  assert.deepEqual(review.changedFiles.toSorted(), expected.toSorted());
  assert.equal(review.reviewedSha, git(tree, 'rev-parse', 'HEAD'));
  assert.equal(git(tree, 'status', '--porcelain'), '');
  for (const line of ['+自提交内容', '+暂存内容', '+后续编辑', '-删除我', '+完整差异末行']) {
    assert.ok(review.diffText.includes(line), line);
  }
  assert.ok(review.diffText.length > 30000);
  const reread = await operations.reviewCommit(repo, base, review.reviewedSha, ['目录/**']);
  assert.equal(reread.diffText, review.diffText);
  write(repo, '其他.txt', '独立提交\n');
  const unrelated = commit(repo, '独立推进启动分支');
  await assert.rejects(operations.reviewCommit(repo, unrelated, review.reviewedSha, ['目录/**']));
  await assert.rejects(operations.reviewCommit(repo, base, '0'.repeat(base.length), ['目录/**']));
  await assert.rejects(operations.reviewCommit(repo, base, review.reviewedSha.slice(0, 8), ['目录/**']));
});

test('忽略大小写的仓库只兼容两端唯一且名称未变的已跟踪文件', async (t) => {
  const original = 'web/test/standaloneChat.test.tsx';
  const approved = 'web/test/StandaloneChat.test.tsx';
  const { repo, base } = repository(t, { [original]: '旧测试\n' });
  write(repo, original, '更新测试\n');
  const modified = commit(repo, '更新已跟踪测试');

  git(repo, 'config', 'core.ignorecase', 'false');
  await assert.rejects(operations.reviewCommit(repo, base, modified, [approved]), /越界/);
  git(repo, 'config', 'core.ignorecase', 'true');
  assert.deepEqual((await operations.reviewCommit(repo, base, modified, [approved])).changedFiles, [original]);
  await assert.rejects(operations.reviewCommit(repo, base, modified, ['web/Test/**']), /越界/);

  write(repo, 'web/test/new.test.tsx', '新测试\n');
  const added = commit(repo, '新增测试');
  await assert.rejects(operations.reviewCommit(repo, modified, added, ['web/test/New.test.tsx']), /越界/);

  git(repo, 'mv', original, 'web/test/temporary.test.tsx');
  git(repo, 'mv', 'web/test/temporary.test.tsx', approved);
  const renamed = commit(repo, '只修改文件名大小写');
  await assert.rejects(operations.reviewCommit(repo, added, renamed, [approved]), /越界/);
});

test('提交对象和路径可读但文件对象缺失时审查失败', async (t) => {
  const { root, repo, base } = repository(t);
  write(repo, '缺失内容.txt', '独有的文件内容\n');
  const sha = commit(repo, '增加文件');
  const blob = git(repo, 'rev-parse', sha + ':缺失内容.txt');
  const objectPath = path.join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
  renameSync(objectPath, path.join(root, '暂存对象'));
  assert.equal(git(repo, 'rev-parse', 'HEAD'), sha);
  assert.equal(git(repo, '-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', base, sha), '缺失内容.txt');
  await assert.rejects(operations.reviewCommit(repo, base, sha, ['缺失内容.txt']));
});

for (const [from, to] of [
  ['范围外/中文 旧名.txt', '允许/中文 新名.txt'],
  ['允许/中文 旧名.txt', '范围外/中文 新名.txt'],
]) {
  test('跨边界改名检查两端：' + from + ' → ' + to, async (t) => {
    const { repo, base, worktreesRoot } = repository(t, { [from]: '完全相同的改名内容\n' });
    const worker = await operations.createRoundWorktree(roundScope(repo, worktreesRoot), subtask, 'main');
    mkdirSync(path.dirname(path.join(worker.worktreePath, to)), { recursive: true });
    git(worker.worktreePath, 'mv', from, to);
    const sha = commit(worker.worktreePath, '工人已提交跨边界改名');
    const review = await operations.reviewCommit(repo, base, sha, ['允许', '范围外']);
    assert.deepEqual(review.changedFiles.toSorted(), [from, to].sort());
    await assert.rejects(operations.finalizeWorktreeReview(worker.worktreePath, base, ['允许']));
  });
}

test('脏主工作区保持原样，未检出的集成分支仅合入受审提交并清理合并现场', async (t) => {
  const { repo, base, worktreesRoot } = repository(t);
  const scope = roundScope(repo, worktreesRoot);
  const target = 'integration';
  git(repo, 'branch', target);
  const targetSha = git(repo, 'rev-parse', target);
  const worker = await operations.createRoundWorktree(scope, subtask, target);
  write(worker.worktreePath, '受审.txt', '固定内容\n');
  const { reviewedSha } = await operations.finalizeWorktreeReview(worker.worktreePath, base, ['受审.txt']);
  write(worker.worktreePath, '后续.txt', '未经审查\n');
  const advanced = commit(worker.worktreePath, '审查后推进分支');
  write(worker.worktreePath, '工人笔记.txt', '待继续编辑\n');

  write(repo, 'base.txt', '主工作区已暂存\n');
  git(repo, 'add', 'base.txt');
  write(repo, 'base.txt', '主工作区继续编辑\n');
  write(repo, '受审.txt', '主工作区同名未跟踪文件\n');
  const head = git(repo, 'rev-parse', 'HEAD');
  const index = git(repo, 'ls-files', '--stage');
  const tracked = readFileSync(path.join(repo, 'base.txt'));
  const untracked = readFileSync(path.join(repo, '受审.txt'));
  const status = () => git(repo, '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all');
  const originalStatus = status();
  const worktrees = git(repo, 'worktree', 'list', '--porcelain');
  assert.equal(originalStatus, 'MM base.txt\n?? 受审.txt');
  assert.equal(git(repo, 'branch', '--show-current'), 'main');

  const merged = await operations.mergeBranchInto(repo, worker.branchName, target, reviewedSha);
  assert.equal(merged, git(repo, 'rev-parse', `refs/heads/${target}`));
  assert.equal(git(repo, 'rev-list', '--parents', '-1', merged), `${merged} ${targetSha} ${reviewedSha}`);
  assert.equal(git(repo, 'show', `${merged}:受审.txt`), '固定内容');
  assert.notEqual(git(repo, 'merge-base', advanced, merged), advanced);
  assert.equal(git(repo, 'ls-tree', '--name-only', merged, '后续.txt'), '');

  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(repo, 'ls-files', '--stage'), index);
  assert.deepEqual(readFileSync(path.join(repo, 'base.txt')), tracked);
  assert.deepEqual(readFileSync(path.join(repo, '受审.txt')), untracked);
  assert.equal(status(), originalStatus);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain'), worktrees);
  assert.deepEqual(mergeWorktreeEntries(worker.branchName), []);
  assert.equal(git(worker.worktreePath, 'rev-parse', 'HEAD'), advanced);
  assert.equal(readFileSync(path.join(worker.worktreePath, '工人笔记.txt'), 'utf8'), '待继续编辑\n');
});

test('固定提交合并冲突保留逻辑分支和原现场，清理合并工作树并隔离各轮解冲突现场', async (t) => {
  const { root, repo, worktreesRoot, base } = repository(t);
  const scope = roundScope(repo, worktreesRoot);
  const worker = await operations.createRoundWorktree(scope, subtask, 'main');
  write(worker.worktreePath, 'base.txt', '工人的受审修改\n');
  const { reviewedSha } = await operations.finalizeWorktreeReview(worker.worktreePath, base, ['base.txt']);
  const target = 'integration';
  const targetTree = path.join(root, 'integration');
  git(repo, 'worktree', 'add', '-b', target, targetTree, base);
  write(targetTree, 'base.txt', '目标独立修改\n');
  const targetCommit = commit(targetTree, '目标修改同一行');
  git(repo, 'worktree', 'remove', '--', targetTree);
  write(worker.worktreePath, 'base.txt', '审查后又改了\n');
  const advanced = commit(worker.worktreePath, '工人分支继续推进');
  write(worker.worktreePath, 'base.txt', '工人未提交的编辑\n');
  const worktrees = git(repo, 'worktree', 'list', '--porcelain');
  const originalFile = readFileSync(path.join(repo, 'base.txt'));

  await assert.rejects(operations.mergeBranchInto(repo, worker.branchName, target, reviewedSha), (err) => {
    assert.ok(err instanceof operations.GitMergeConflictError);
    assert.equal(err.sourceBranch, worker.branchName);
    assert.equal(err.targetBranch, target);
    assert.deepEqual(err.conflictFiles, ['base.txt']);
    return true;
  });
  assert.equal(git(repo, 'rev-parse', `refs/heads/${target}`), targetCommit);
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
  assert.deepEqual(readFileSync(path.join(repo, 'base.txt')), originalFile);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(git(repo, 'worktree', 'list', '--porcelain'), worktrees);
  assert.deepEqual(mergeWorktreeEntries(worker.branchName), []);
  assert.equal(git(worker.worktreePath, 'rev-parse', 'HEAD'), advanced);
  assert.equal(readFileSync(path.join(worker.worktreePath, 'base.txt'), 'utf8'), '工人未提交的编辑\n');

  const prepare = (roundId: string) => operations.prepareConflictWorktree(
    repo, 'repo', scope.taskId, worker.branchName, target, { roundId, worktreesRoot, sourceCommit: reviewedSha, targetCommit },
  );
  const first = await prepare(scope.roundId);
  const next = await prepare(operations.createRoundId());
  assert.notEqual(first.worktreePath, next.worktreePath);
  for (const wt of [first, next]) {
    assert.ok(path.resolve(wt.worktreePath).startsWith(worktreesRoot + path.sep));
    assert.equal(wt.sourceCommit, reviewedSha);
    assert.equal(wt.targetCommit, targetCommit);
    assert.deepEqual(wt.conflictFiles, ['base.txt']);
    assert.equal(git(wt.worktreePath, 'rev-parse', 'HEAD'), reviewedSha);
  }
  await assert.rejects(prepare(scope.roundId));
  assert.equal(git(repo, 'rev-parse', `refs/heads/${target}`), targetCommit);
});

function integrationFixture(t: TestContext, verifyScript = '') {
  const { root, repo, worktreesRoot, base } = repository(t, {
    'verify.cjs': verifyScript,
    '.gitignore': 'node_modules/\n',
  });
  const integration = path.join(root, 'integration');
  git(repo, 'worktree', 'add', '-b', 'integration', integration, base);
  write(integration, '交付 内容.txt', '已审查\n');
  const integrationSha = commit(integration, '集成已审查内容');
  const options = {
    targetBranch: 'main', integrationBranch: 'integration',
    targetSha: base, integrationSha, worktreesRoot,
    verifyCommand: verifyScript ? 'node verify.cjs' : '',
  };
  return { repo, integration, base, options };
}

test('候选审查在挂载依赖和验收之前执行，审查改写候选时阻断发布', async (t) => {
  const { repo, options, base } = integrationFixture(t, 'console.log("已校验")');
  write(repo, 'node_modules/local-dependency/index.js', 'module.exports = 42;');
  const logs: string[] = [];
  let reviewed = false;
  await assert.rejects(operations.publishCandidate(repo, {
    ...options,
    onCandidate: async (cwd, sha) => {
      assert.equal(sha, git(cwd, 'rev-parse', 'HEAD'));
      assert.equal(existsSync(path.join(cwd, 'node_modules')), false);
      write(cwd, '交付 内容.txt', '审查过程中改写了已审查内容');
      reviewed = true;
    },
    onLog: (_, message) => logs.push(message),
  }), /未提交改动/);
  assert.ok(reviewed);
  assert.deepEqual(logs, []);
  assert.equal(git(repo, 'rev-parse', 'main'), base);
});

test('已检出目标安全快进，校验依赖可用，发布 SHA 等于校验时的 HEAD', async (t) => {
  const fixture = integrationFixture(t, [
    "const { execFileSync } = require('node:child_process');",
    "const fs = require('node:fs');",
    "if (require('local-dependency') !== 42 || !fs.existsSync('交付 内容.txt') || !fs.existsSync('target.txt')) process.exit(23);",
    "fs.writeFileSync('verify.tmp', '校验产物');",
    "fs.mkdirSync('node_modules/.cache');",
    "fs.writeFileSync('node_modules/.cache/verify.tmp', '校验缓存');",
    "console.log(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());",
  ].join('\n'));
  const { repo, options } = fixture;
  write(repo, 'target.txt', '目标分支的独立修改\n');
  options.targetSha = commit(repo, '推进目标');
  write(repo, 'node_modules/local-dependency/index.js', 'module.exports = 42;\n');
  const logs: string[] = [];
  const result = await operations.publishCandidate(repo, { ...options, onLog: (_, text) => logs.push(text) });
  assert.equal(result.verification, 'passed');
  assert.match(result.candidateSha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
  assert.equal(result.candidateSha, result.output.trim());
  assert.equal(result.candidateSha, logs.join('').trim());
  assert.equal(git(repo, 'rev-parse', 'HEAD'), result.candidateSha);
  git(repo, 'merge-base', '--is-ancestor', options.targetSha, result.candidateSha);
  git(repo, 'merge-base', '--is-ancestor', options.integrationSha, result.candidateSha);
  assert.equal(readFileSync(path.join(repo, '交付 内容.txt'), 'utf8'), '已审查\n');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.deepEqual(detachedCandidates(repo), []);
  assert.equal(existsSync(path.join(repo, 'node_modules/.cache')), false);
  assert.equal(readFileSync(path.join(repo, 'node_modules/local-dependency/index.js'), 'utf8'), 'module.exports = 42;\n');
});

test('未检出目标按旧值更新，无校验命令保留未配置语义', async (t) => {
  const { repo, base, options } = integrationFixture(t);
  git(repo, 'switch', '-c', 'other');
  write(repo, '本地.txt', '其他分支的工作\n');
  const result = await operations.publishCandidate(repo, options);
  assert.equal(result.verification, 'unconfigured');
  assert.equal(git(repo, 'rev-parse', 'main'), result.candidateSha);
  assert.equal(git(repo, 'branch', '--show-current'), 'other');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
  assert.equal(readFileSync(path.join(repo, '本地.txt'), 'utf8'), '其他分支的工作\n');
});

test('候选工作树用已有 npm 工作区依赖和本地命令执行 npm run build', async (t) => {
  const { root, repo, worktreesRoot, base } = repository(t, {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({
      name: 'fixture-root', private: true, workspaces: ['packages/*'],
      scripts: { build: 'npm run build --workspace=fixture-app' },
    }),
    'packages/app/package.json': JSON.stringify({
      name: 'fixture-app', version: '1.0.0', scripts: { build: 'fixture-check' },
      dependencies: { 'fixture-check': 'file:../../vendor/fixture-check', 'fixture-lib': '1.0.0' },
    }),
    'packages/lib/package.json': JSON.stringify({ name: 'fixture-lib', version: '1.0.0', main: 'index.cjs' }),
    'packages/lib/index.cjs': 'module.exports = 1;\n',
    'vendor/fixture-check/package.json': JSON.stringify({
      name: 'fixture-check', version: '1.0.0', bin: { 'fixture-check': 'check.cjs' },
    }),
    'vendor/fixture-check/check.cjs': [
      '#!/usr/bin/env node',
      "const { execFileSync } = require('node:child_process');",
      "const fs = require('node:fs');",
      "if (fs.readFileSync('交付.txt', 'utf8') !== '已验内容') process.exit(39);",
      "if (require(require.resolve('fixture-lib', { paths: [process.cwd()] })) !== 2) process.exit(40);",
      "console.log(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());",
    ].join('\n'),
  });
  execSync('npm install --offline --install-links=true --ignore-scripts --no-audit --no-fund --package-lock=false', {
    cwd: repo, windowsHide: true, stdio: 'pipe', env: { ...process.env, npm_config_cache: path.join(root, 'npm-cache') },
  });
  const integration = path.join(root, 'integration');
  git(repo, 'worktree', 'add', '-b', 'integration', integration, base);
  write(integration, 'packages/app/交付.txt', '已验内容');
  write(integration, 'packages/lib/index.cjs', 'module.exports = 2;\n');
  const integrationSha = commit(integration, '交付候选工作区内容');
  const result = await operations.publishCandidate(integration, {
    targetBranch: 'main', targetSha: base, integrationBranch: 'integration', integrationSha,
    verifyCommand: 'npm run build', worktreesRoot,
  });
  assert.equal(result.verification, 'passed');
  assert.ok(result.output.split(/\r?\n/).includes(result.candidateSha));
  assert.equal(git(repo, 'rev-parse', 'main'), result.candidateSha);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('另一个工作树检出的脏目标保留暂存和未暂存内容', async (t) => {
  const { repo, integration, options } = integrationFixture(t);
  write(repo, 'base.txt', '已暂存\n');
  git(repo, 'add', 'base.txt');
  write(repo, 'base.txt', '仍在编辑\n');
  await assert.rejects(operations.publishCandidate(integration, options));
  assert.equal(git(repo, 'rev-parse', 'main'), options.targetSha);
  assert.equal(git(repo, 'show', ':base.txt'), '已暂存');
  assert.equal(readFileSync(path.join(repo, 'base.txt'), 'utf8'), '仍在编辑\n');
});

test('候选新增跟踪文件与目标忽略文件同名时保留目标引用、索引和内容', async (t) => {
  const filename = '本地 设置.txt';
  const { root, repo, worktreesRoot, base } = repository(t, { '.gitignore': filename + '\n' });
  const integration = path.join(root, 'integration');
  git(repo, 'worktree', 'add', '-b', 'integration', integration, base);
  write(integration, filename, '候选提交的配置\n');
  git(integration, 'add', '-f', '--', filename);
  const integrationSha = commit(integration, '提交同名配置');
  assert.equal(git(integration, 'show', 'HEAD:' + filename), '候选提交的配置');

  write(repo, filename, '需要保留的本机配置\n');
  git(repo, 'check-ignore', '-q', '--', filename);
  const indexTree = git(repo, 'write-tree');
  await assert.rejects(operations.publishCandidate(repo, {
    targetBranch: 'main', targetSha: base, integrationBranch: 'integration', integrationSha, worktreesRoot,
  }));
  assert.equal(git(repo, 'rev-parse', 'refs/heads/main'), base);
  assert.equal(git(repo, 'write-tree'), indexTree);
  assert.equal(readFileSync(path.join(repo, filename), 'utf8'), '需要保留的本机配置\n');
});

test('校验中目标推进时保留外部提交', async (t) => {
  const { repo, options } = integrationFixture(t, [
    "const { execFileSync } = require('node:child_process');",
    "execFileSync('git', ['update-ref', 'refs/heads/main', 'refs/heads/competing']);",
  ].join('\n'));
  git(repo, 'switch', '-c', 'competing');
  write(repo, '并行修改.txt', '另一个发布\n');
  const competing = commit(repo, '独立推进');
  await assert.rejects(operations.publishCandidate(repo, options));
  assert.equal(git(repo, 'rev-parse', 'main'), competing);
  assert.equal(git(repo, 'branch', '--show-current'), 'competing');
});

function detachedCandidates(repo: string): string[] {
  return git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    .map((record) => record.split('\0')).filter((fields) => fields.includes('detached'))
    .map(([directory]) => directory.slice('worktree '.length));
}

for (const [name, command, reason] of [
  ['校验修改候选文件后失败', `
require('node:fs').writeFileSync('base.txt', '未经审查');
process.stderr.write('模拟校验失败');
process.exitCode = 17;
`, /模拟校验失败[\s\S]*跟踪内容/],
  ['校验移动候选 HEAD', "git('commit', '--allow-empty', '-m', '新提交');", /提交已变更/],
  ['校验设置跳过工作区检查标志', "git('update-index', '--skip-worktree', 'base.txt');", /跳过工作区检查/],
  ['校验设置假定未修改标志', "git('update-index', '--assume-unchanged', 'base.txt');", /跳过工作区检查/],
] as const) {
  test(name + '时禁止发布并保留候选', async (t) => {
    const { repo, options } = integrationFixture(t, `
const { execFileSync } = require('node:child_process');
const git = (...args) => execFileSync('git', args);
${command}
`);
    await assert.rejects(operations.publishCandidate(repo, options), reason);
    assert.equal(git(repo, 'rev-parse', 'main'), options.targetSha);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    const candidates = detachedCandidates(repo);
    assert.equal(candidates.length, 1);
    assert.ok(existsSync(candidates[0]));
  });
}

test('校验替换依赖链接时保留候选与原始校验错误', async (t) => {
  const { repo, options } = integrationFixture(t, `
const fs = require('node:fs');
fs.renameSync('node_modules/local-dependency', 'node_modules/原依赖');
fs.mkdirSync('node_modules/local-dependency');
fs.writeFileSync('node_modules/local-dependency/verify.tmp', '替换依赖入口');
process.stderr.write('模拟依赖校验失败');
process.exitCode = 17;
`);
  write(repo, 'node_modules/local-dependency/index.js', 'module.exports = 42;\n');
  await assert.rejects(operations.publishCandidate(repo, options), /模拟依赖校验失败[\s\S]*依赖未能安全拆除/);
  assert.equal(git(repo, 'rev-parse', 'main'), options.targetSha);
  const candidates = detachedCandidates(repo);
  assert.equal(candidates.length, 1);
  assert.equal(readFileSync(path.join(candidates[0], 'node_modules/local-dependency/verify.tmp'), 'utf8'), '替换依赖入口');
  assert.equal(readFileSync(path.join(repo, 'node_modules/local-dependency/index.js'), 'utf8'), 'module.exports = 42;\n');
});

test('Windows 校验移走依赖联接时保留候选和外部依赖', { skip: process.platform !== 'win32' }, async (t) => {
  const { repo, options } = integrationFixture(t, `
const fs = require('node:fs');
fs.mkdirSync('产物');
fs.renameSync('node_modules/local-dependency', '产物/移走的依赖');
`);
  write(repo, 'node_modules/local-dependency/index.js', 'module.exports = 42;\n');
  await assert.rejects(operations.publishCandidate(repo, options), /候选仍含目录链接/);
  assert.equal(git(repo, 'rev-parse', 'main'), options.targetSha);
  const candidates = detachedCandidates(repo);
  assert.equal(candidates.length, 1);
  assert.ok(existsSync(path.join(candidates[0], '产物/移走的依赖')));
  assert.equal(readFileSync(path.join(repo, 'node_modules/local-dependency/index.js'), 'utf8'), 'module.exports = 42;\n');
});

test('候选合并冲突时目标 HEAD 和工作区保持原样', async (t) => {
  const { repo, integration, options } = integrationFixture(t);
  write(repo, 'base.txt', '目标修改\n');
  options.targetSha = commit(repo, '目标修改基线文件');
  write(integration, 'base.txt', '集成修改\n');
  options.integrationSha = commit(integration, '集成修改同一行');
  await assert.rejects(operations.publishCandidate(repo, options));
  assert.equal(git(repo, 'rev-parse', 'main'), options.targetSha);
  assert.equal(readFileSync(path.join(repo, 'base.txt'), 'utf8'), '目标修改\n');
  assert.equal(git(repo, 'status', '--porcelain'), '');
});
