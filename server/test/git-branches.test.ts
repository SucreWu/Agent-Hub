import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'agent-hub-branches-db-'));
const previousDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = dataDir;
const gitBranches = await import('../src/git.js');
const { db } = await import('../src/db.js');

after(() => {
  try {
    db.close();
  } finally {
    if (previousDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
    else process.env.AGENT_HUB_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'agent-hub-branches-'));
  try {
    await run(realpathSync(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createRepo(repoPath: string, branch = 'main', initialCommit = true): string {
  mkdirSync(repoPath, { recursive: true });
  git(repoPath, 'init', '-b', branch);
  git(repoPath, 'config', 'user.name', '分支测试');
  git(repoPath, 'config', 'user.email', 'git-test@example.invalid');
  git(repoPath, 'config', 'commit.gpgsign', 'false');
  if (initialCommit) {
    writeFileSync(path.join(repoPath, 'base.txt'), '初始内容\n', 'utf8');
    git(repoPath, 'add', 'base.txt');
    git(repoPath, 'commit', '-m', '初始提交');
  }
  return repoPath;
}

test('读取本地分支并过滤调度器分支，分离 HEAD 时没有当前分支', async () => {
  await withDirectory(async (directory) => {
    const repo = createRepo(directory);
    for (const branch of ['feature/demo', 'agent-run/task', 'agent-candidate/task']) {
      git(repo, 'branch', branch);
    }
    git(repo, 'update-ref', 'refs/remotes/origin/remote-only', 'HEAD');
    git(repo, 'tag', 'main');

    const branches = await gitBranches.listLocalBranches(repo);
    assert.equal(branches.isGitRepo, true);
    assert.equal(branches.currentBranch, 'main');
    assert.deepEqual([...branches.branches].sort(), ['feature/demo', 'main']);

    git(repo, 'switch', '--detach');
    assert.deepEqual(await gitBranches.listLocalBranches(repo), { ...branches, currentBranch: null });
    assert.deepEqual(await gitBranches.inspectRepoDirectory(repo), {
      path: repo, mode: 'single', isGitRepo: true, repos: [{
        name: path.basename(repo), path: repo, currentBranch: null,
        branches: branches.branches, suggestedDefaultBranch: 'main',
      }],
    });
  });
});

test('非工作区目录、普通文件和裸仓库均没有本地工作区分支列表', async () => {
  await withDirectory(async (directory) => {
    const file = path.join(directory, '普通文件.txt');
    writeFileSync(file, '普通文件', 'utf8');
    const bare = path.join(directory, 'bare');
    git(directory, 'init', '--bare', bare);
    for (const invalidPath of [directory, file, bare, path.join(directory, '不存在')]) {
      assert.equal(await gitBranches.isGitRepository(invalidPath), false);
      assert.deepEqual(await gitBranches.listLocalBranches(invalidPath), {
        isGitRepo: false, currentBranch: null, branches: [],
      });
    }
  });
});

test('探测带空格的单仓路径并优先建议 main，普通子目录不算独立仓库', async () => {
  await withDirectory(async (directory) => {
    const repo = createRepo(path.join(directory, '仓库 甲'));
    git(repo, 'switch', '-c', 'develop');
    const nested = path.join(repo, 'src');
    mkdirSync(nested);

    const result = await gitBranches.inspectRepoDirectory(`  ${path.join(repo, '.')}  `);
    assert.deepEqual(result, {
      path: repo, mode: 'single', isGitRepo: true, repos: [{
        name: '仓库 甲', path: repo, currentBranch: 'develop',
        branches: ['develop', 'main'], suggestedDefaultBranch: 'main',
      }],
    });
    assert.equal(await gitBranches.isGitRepository(nested), true);
    assert.deepEqual(await gitBranches.inspectRepoDirectory(nested), {
      path: nested, mode: 'none', isGitRepo: false, repos: [],
    });
  });
});

test('多仓只探测直接子目录，支持 .git 文件并按仓库目录名排序', async () => {
  await withDirectory(async (directory) => {
    const second = createRepo(path.join(directory, 'z-repo'), 'develop');
    const first = path.join(directory, 'a-worktree');
    git(second, 'worktree', 'add', '-b', 'feature/linked', first);
    createRepo(path.join(directory, '.hidden'));
    createRepo(path.join(directory, 'node_modules'));
    createRepo(path.join(directory, 'ordinary', 'deep-repo'));

    const { path: inspectedPath, mode, isGitRepo, repos } = await gitBranches.inspectRepoDirectory(directory);
    assert.equal(inspectedPath, directory);
    assert.equal(mode, 'multi');
    assert.equal(isGitRepo, false);
    assert.deepEqual(repos.map(({ name, path, currentBranch, suggestedDefaultBranch }) => ({
      name, path, currentBranch, suggestedDefaultBranch,
    })), [
      { name: 'a-worktree', path: first, currentBranch: 'feature/linked', suggestedDefaultBranch: 'feature/linked' },
      { name: 'z-repo', path: second, currentBranch: 'develop', suggestedDefaultBranch: 'develop' },
    ]);
    assert.deepEqual(await gitBranches.inspectRepoDirectory(first), {
      path: first, mode: 'single', isGitRepo: true, repos: [repos[0]],
    });
  });
});

test('空目录返回无仓库，空白、缺失和非目录路径报错', async () => {
  await withDirectory(async (directory) => {
    assert.deepEqual(await gitBranches.inspectRepoDirectory(directory), {
      path: directory, mode: 'none', isGitRepo: false, repos: [],
    });
    const file = path.join(directory, '普通文件.txt');
    writeFileSync(file, '普通文件', 'utf8');
    await assert.rejects(gitBranches.inspectRepoDirectory('  '), /目录路径不能为空/);
    await assert.rejects(gitBranches.inspectRepoDirectory(path.join(directory, '不存在')), /目录不存在/);
    await assert.rejects(gitBranches.inspectRepoDirectory(file), /不是目录/);
  });
});

test('分支名去除首尾空白并拒绝非法名称及内部分支前缀', async () => {
  assert.equal(await gitBranches.validateLocalBranchName('  feature/仓库  '), 'feature/仓库');
  for (const branch of ['  ', '-feature', 'HEAD', 'bad..name', 'bad name', 'bad.lock', '@{-1}']) {
    await assert.rejects(gitBranches.validateLocalBranchName(branch), /分支名/);
  }
  for (const branch of ['agent-run/task', 'agent-candidate/task', 'feature/agent-run/task', 'feature/agent-candidate/task']) {
    await assert.rejects(gitBranches.validateLocalBranchName(branch), /保留/);
  }
});

test('从指定基线创建本地分支时保留当前分支、暂存区与未提交文件，重复执行返回已有提交', async () => {
  await withDirectory(async (directory) => {
    const repo = createRepo(directory);
    git(repo, 'switch', '-c', 'develop');
    git(repo, 'commit', '--allow-empty', '-m', '开发分支提交');
    const fallbackSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'switch', 'main');
    const currentSha = git(repo, 'rev-parse', 'HEAD');
    assert.notEqual(fallbackSha, currentSha);
    git(repo, 'tag', 'develop', currentSha);

    const tracked = path.join(repo, 'base.txt');
    const untracked = path.join(repo, '未跟踪.txt');
    writeFileSync(tracked, '暂存内容\n', 'utf8');
    git(repo, 'add', 'base.txt');
    writeFileSync(tracked, '编辑内容\n', 'utf8');
    writeFileSync(untracked, '未跟踪内容\n', 'utf8');
    const status = git(repo, 'status', '--porcelain');
    const index = git(repo, 'ls-files', '--stage');

    assert.deepEqual(await gitBranches.ensureLocalBranch(repo, '  feature/new  ', ' develop '), {
      branchName: 'feature/new', created: true, baseSha: fallbackSha,
    });
    assert.equal(git(repo, 'rev-parse', 'refs/heads/feature/new'), fallbackSha);
    assert.deepEqual(await gitBranches.ensureLocalBranch(repo, 'feature/new', 'main'), {
      branchName: 'feature/new', created: false, baseSha: fallbackSha,
    });
    assert.equal(git(repo, 'branch', '--show-current'), 'main');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), currentSha);
    assert.equal(git(repo, 'status', '--porcelain'), status);
    assert.equal(git(repo, 'ls-files', '--stage'), index);
    assert.equal(readFileSync(tracked, 'utf8'), '编辑内容\n');
    assert.equal(readFileSync(untracked, 'utf8'), '未跟踪内容\n');
  });
});

test('基线不存在时依次回退到 main 和 HEAD，并串行处理并发创建', async () => {
  await withDirectory(async (directory) => {
    const repo = createRepo(directory);
    const mainSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'switch', '-c', 'develop');
    git(repo, 'commit', '--allow-empty', '-m', '推进当前分支');
    const headSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'tag', 'main', headSha);
    assert.deepEqual(await gitBranches.ensureLocalBranch(repo, 'from-main', '不存在'), {
      branchName: 'from-main', created: true, baseSha: mainSha,
    });

    const other = createRepo(path.join(directory, 'other'), 'develop');
    const otherSha = git(other, 'rev-parse', 'HEAD');
    const results = await Promise.all([
      gitBranches.ensureLocalBranch(other, 'from-head', '不存在'),
      gitBranches.ensureLocalBranch(other, 'from-head', '不存在'),
    ]);
    assert.deepEqual(results.map(({ created }) => created).sort(), [false, true]);
    assert.ok(results.every(({ branchName, baseSha }) => branchName === 'from-head' && baseSha === otherSha));
  });
});

test('分支创建拒绝无初始提交、非仓库和同名前缀引用冲突', async () => {
  await withDirectory(async (directory) => {
    const empty = createRepo(path.join(directory, 'empty'), 'main', false);
    await assert.rejects(gitBranches.ensureLocalBranch(empty, 'feature/new'), /仓库尚无初始提交，无法创建本地分支/);
    await assert.rejects(gitBranches.ensureLocalBranch(directory, 'feature/new'), /Git 仓库/);

    const repo = createRepo(path.join(directory, 'repo'));
    await assert.rejects(gitBranches.ensureLocalBranch(repo, 'agent-candidate/new'), /保留/);
    git(repo, 'branch', 'feature/child');
    await assert.rejects(gitBranches.ensureLocalBranch(repo, 'feature'));
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/feature'), 'refs/heads/feature/child');
  });
});
