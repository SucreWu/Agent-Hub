import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { cleanupRoundWorktree, createRoundId, createRoundWorktree, gitExec, isGitRepository } from './git.js';
import { displayManagedPath, resolveRuntimeDir } from './runtimePaths.js';
import type { RepoRecord } from './types.js';

const excludedNames = new Set(['node_modules', 'dist', 'build', 'target', 'coverage', '__pycache__', 'venv', 'instance.json']);
const privateFile = /(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|id_(?:rsa|dsa|ecdsa|ed25519))(?:[._-]|$)|\.(?:pem|key|pfx|p12|jks|keystore|db|sqlite3?)(?:-wal|-shm|-journal)?$|^auth\.json$/i;

async function createCopyDir(root: string, original: string, sessionKey?: string) {
  const prefix = join(root, 'agent-hub-read-');
  if (sessionKey) {
    // 对按工作目录区分会话的 CLI 保持路径稳定，每轮重建内容。已有目录绝不接管。
    const key = JSON.stringify([resolveRuntimeDir('data'), original, sessionKey]);
    const dir = prefix + createHash('sha256').update(key).digest('hex').slice(0, 24);
    try {
      await mkdir(dir, { mode: 0o700 });
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return mkdtemp(prefix);
}

/** 给无原生沙箱的只读调用提供当前文件副本，隔离相对路径写入。 */
export async function openReadonlyCopy(source: string, sessionKey?: string) {
  const root = await realpath(tmpdir());
  const original = await realpath(source);
  const excluded = [resolveRuntimeDir('data'), resolveRuntimeDir('worktrees')];
  const temp = await createCopyDir(root, original, sessionKey);
  const cwd = join(temp, 'site');
  const owner = await lstat(temp, { bigint: true });
  async function close() {
    const current = await lstat(temp, { bigint: true });
    if (dirname(temp) !== root || !current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino) {
      throw new Error('临时现场归属发生变化，已停止清理');
    }
    await rm(temp, { recursive: true, maxRetries: 3, retryDelay: 100 });
  }
  try {
    await cp(original, cwd, {
      recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
      filter: async (entry) => {
        if (entry === original) return true;
        const name = basename(entry).toLowerCase();
        if (name.startsWith('.') || excludedNames.has(name) || privateFile.test(name)) return false;
        if (excluded.some((dir) => relative(dir, entry) === '')) return false;
        const stat = await lstat(entry);
        return stat.isDirectory() || (stat.isFile() && stat.nlink === 1);
      },
    });
    return { cwd, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** 规划只读取指定分支的已提交版本，主工作区的当前分支和本地改动不参与规划。 */
export async function withPlanningWorkspace<T>(
  taskId: string, repo: RepoRecord, branch: string,
  plan: (cwd: string, targetSha: string | null) => Promise<T>,
): Promise<T> {
  const repoPath = repo.path;
  if (!await isGitRepository(repoPath)) {
    // 兼容尚未初始化 Git 的普通目录。已有 Git 元数据却无法读取时禁止退回主工作区。
    const bare = existsSync(join(repoPath, 'HEAD')) && existsSync(join(repoPath, 'objects'));
    if (branch !== (repo.defaultBranch || 'main') || existsSync(join(repoPath, '.git')) || bare) {
      throw new Error('无法确认目标仓库的 Git 工作区，请检查仓库状态和访问权限');
    }
    const snapshot = await openReadonlyCopy(repoPath);
    try {
      return await plan(snapshot.cwd, null);
    } finally {
      await snapshot.close();
    }
  }
  const targetSha = await gitExec(repoPath, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`])
    .catch((cause) => { throw new Error(`目标分支 ${branch} 不存在或没有可供规划的提交`, { cause }); });
  const scope = { taskId, repoPath, roundId: createRoundId() };
  const site = await createRoundWorktree(scope, 'planner', targetSha);
  try {
    if (site.baselineSha !== targetSha) throw new Error('规划工作树与目标分支提交不一致');
    return await plan(site.worktreePath, targetSha);
  } finally {
    // 非预期提交和未提交改动均保留，阻止工作区被改动后仍发布只读规划结果。
    const head = await gitExec(site.worktreePath, ['rev-parse', 'HEAD']).catch(() => null);
    if (head !== targetSha) {
      throw new Error(`规划工作树的提交已变化或无法确认，已保留现场：${displayManagedPath(site.worktreePath)}`);
    }
    const cleanup = await cleanupRoundWorktree(scope, 'planner', site);
    if (!cleanup.removed) throw new Error(`规划工作树未通过只读检查：${cleanup.reason}`);
  }
}
