import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { terminateChildProcess } from './adapters/cliSupport.js';
import { WORKTREES_DIR } from './db.js';
import { displayManagedPath } from './runtimePaths.js';
import type { MergeConflictInfo } from './types.js';

const execFileAsync = promisify(execFile);
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

export async function gitExec(cwd: string, args: string[]): Promise<string> {
  return (await gitOutput(cwd, args)).trim();
}

async function gitOutput(cwd: string, args: string[], env = process.env): Promise<string> {
  // 固定 SHA 始终指向原始对象，避免本地替换引用改变审查或合并的内容。
  const { stdout } = await execFileAsync('git', ['--no-replace-objects', ...NO_HOOKS, ...args], {
    cwd,
    env,
    windowsHide: true,
    maxBuffer: Infinity,
  });
  return stdout;
}

export interface LocalBranchList {
  isGitRepo: boolean;
  currentBranch: string | null;
  branches: string[];
}

export interface InspectedGitRepo {
  name: string;
  path: string;
  currentBranch: string | null;
  branches: string[];
  suggestedDefaultBranch: string;
}

export interface DirectoryInspectResult {
  path: string;
  mode: 'single' | 'multi' | 'none';
  isGitRepo: boolean;
  repos: InspectedGitRepo[];
}

export interface EnsureLocalBranchResult {
  branchName: string;
  created: boolean;
  baseSha: string;
}

const RESERVED_BRANCH_PREFIXES = ['agent-run/', 'agent-candidate/'];

export async function validateLocalBranchName(branchName: string): Promise<string> {
  const name = branchName.trim();
  if (!name) throw new Error('分支名不能为空');
  if (name.startsWith('-')) throw new Error('分支名不能以 - 开头');
  if (name === 'HEAD') throw new Error('分支名不能为 HEAD');
  if (RESERVED_BRANCH_PREFIXES.some((prefix) => name.includes(prefix))) {
    throw new Error(`分支名包含调度器保留前缀：${name}`);
  }

  const checked = await execFileAsync('git', ['check-ref-format', '--branch', name], { windowsHide: true })
    .catch((cause) => { throw new Error(`Git 分支名不合法：${name}`, { cause }); });
  if (checked.stdout.trim() !== name) throw new Error(`Git 分支名必须使用实际名称：${name}`);
  return name;
}

export async function isGitRepository(dirPath: string): Promise<boolean> {
  try {
    if (!(await fs.promises.stat(dirPath)).isDirectory()) return false;
    return (await gitExec(dirPath, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  } catch {
    return false;
  }
}

export async function listLocalBranches(repoPath: string): Promise<LocalBranchList> {
  if (!(await isGitRepository(repoPath))) {
    return { isGitRepo: false, currentBranch: null, branches: [] };
  }

  const [refs, current] = await Promise.all([
    // 直接移除 refs/heads/，避免与标签同名时 Git 将分支缩写为 heads/名称。
    gitOutput(repoPath, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/']),
    gitOutput(repoPath, ['branch', '--show-current']),
  ]);
  const branches = refs.split(/\r?\n/).filter((name) =>
    name && !RESERVED_BRANCH_PREFIXES.some((prefix) => name.startsWith(prefix)));
  const currentBranch = current.replace(/\r?\n$/, '') || null;
  return { isGitRepo: true, currentBranch, branches: [...new Set(branches)] };
}

async function inspectGitRoot(directory: string): Promise<InspectedGitRepo | null> {
  const topLevel = await gitOutput(directory, ['rev-parse', '--show-toplevel']).catch(() => '');
  if (!topLevel) return null;
  const rootPath = topLevel.replace(/\r?\n$/, '');
  const [root, requested] = await Promise.all([fs.promises.realpath(rootPath), fs.promises.realpath(directory)]);
  if (!samePath(root, requested)) return null;

  const { isGitRepo, currentBranch, branches } = await listLocalBranches(directory);
  if (!isGitRepo) return null;
  return {
    name: path.basename(directory),
    path: directory,
    currentBranch,
    branches,
    suggestedDefaultBranch: branches.includes('main') ? 'main' : currentBranch || branches[0] || 'main',
  };
}

export async function inspectRepoDirectory(dirPath: string): Promise<DirectoryInspectResult> {
  const input = dirPath.trim();
  if (!input) throw new Error('目录路径不能为空');
  const directory = path.resolve(input);
  const stats = await fs.promises.stat(directory).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') throw new Error(`目录不存在：${directory}`, { cause });
    throw new Error(`无法访问目录：${directory}`, { cause });
  });
  if (!stats.isDirectory()) throw new Error(`路径不是目录：${directory}`);

  const repo = await inspectGitRoot(directory);
  if (repo) return { path: directory, mode: 'single', isGitRepo: true, repos: [repo] };

  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const repos: InspectedGitRepo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const child = path.join(directory, entry.name);
    const marker = await fs.promises.stat(path.join(child, '.git')).catch(() => null);
    if (!marker || (!marker.isFile() && !marker.isDirectory())) continue;
    const childRepo = await inspectGitRoot(child);
    if (childRepo) repos.push(childRepo);
  }

  repos.sort((left, right) => left.name.localeCompare(right.name));
  return { path: directory, mode: repos.length ? 'multi' : 'none', isGitRepo: false, repos };
}

export async function ensureLocalBranch(
  repoPath: string, branchName: string, fallbackBaseBranch?: string
): Promise<EnsureLocalBranchResult> {
  const name = await validateLocalBranchName(branchName);
  if (!(await isGitRepository(repoPath))) throw new Error(`路径不在有效的 Git 仓库工作区内：${repoPath}`);

  return withRepoLock(repoPath, async () => {
    const ref = `refs/heads/${name}`;
    const refs = await gitExec(repoPath, ['for-each-ref', '--format=%(refname)%00%(objectname)', ref]);
    // Git 还会列出以该引用为目录前缀的分支，必须核对完整引用名。
    const existing = refs.split(/\r?\n/).find((line) => line.startsWith(`${ref}\0`));
    if (existing) return { branchName: name, created: false, baseSha: existing.slice(ref.length + 1) };

    const fallback = fallbackBaseBranch?.trim();
    const bases = ['refs/heads/main', 'HEAD'];
    if (fallback) {
      bases.unshift(fallback);
      if (!fallback.startsWith('refs/')) bases.unshift(`refs/heads/${fallback}`);
    }
    for (const base of new Set(bases)) {
      const baseSha = await branchBaseline(repoPath, base).catch(() => null);
      if (!baseSha) continue;
      await gitExec(repoPath, ['branch', '--', name, baseSha]);
      return { branchName: name, created: true, baseSha };
    }
    throw new Error('仓库尚无初始提交，无法创建本地分支');
  });
}

export class GitMergeConflictError extends Error implements MergeConflictInfo {
  constructor(
    public readonly sourceBranch: string,
    public readonly targetBranch: string,
    public readonly conflictFiles: string[]
  ) {
    super(`合并 ${sourceBranch} 到 ${targetBranch} 时发生冲突：${conflictFiles.join('、')}`);
    this.name = 'GitMergeConflictError';
  }
}

export interface ConflictWorktree {
  worktreePath: string;
  sourceCommit: string;
  targetCommit: string;
  conflictFiles: string[];
}

export async function ensureBranch(repoPath: string, branchName: string, baseBranch: string): Promise<void> {
  const listBranch = ['branch', '--list', branchName];
  if (await gitExec(repoPath, listBranch)) return;

  await withRepoLock(repoPath, async () => {
    if (!(await gitExec(repoPath, listBranch))) {
      await gitExec(repoPath, ['branch', branchName, baseBranch]);
    }
  });
}

export interface RoundScope {
  repoPath: string;
  taskId: string;
  roundId: string;
  worktreesRoot?: string;
}

export interface RoundBranch {
  branchName: string;
  baselineSha: string;
}

export interface RoundWorktree extends RoundBranch {
  worktreePath: string;
}

export interface CleanupResult {
  removed: boolean;
  reason: string;
}

interface WorktreeOwner {
  repository: string;
  taskId: string;
  roundId: string;
  kind: 'worker' | 'conflict';
  key: string;
  branchName: string;
  baselineSha: string;
}

export function createRoundId(): string {
  return randomUUID();
}

function checkedComponent(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value)) {
    throw new Error(`无效的执行现场标识：${value}`);
  }
  return value;
}

function samePath(left: string, right: string): boolean {
  return path.relative(left, right) === '';
}

function assertManagedPath(root: string, worktreePath: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(worktreePath));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`路径超出受管工作树根目录：${displayManagedPath(worktreePath)}`);
  }
  let current = path.resolve(root);
  for (const part of ['', ...relative.split(path.sep)]) {
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`受管工作树路径含符号链接或目录联接：${displayManagedPath(current)}`);
    }
  }
}

async function repositoryDirectory(directory: string): Promise<string> {
  const common = await gitExec(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const real = fs.realpathSync.native(common);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function repositoryKey(repository: string): string {
  return createHash('sha256').update(repository).digest('hex').slice(0, 20);
}

async function roundLocation(scope: RoundScope) {
  const repository = await repositoryDirectory(scope.repoPath);
  const parts = [repositoryKey(repository), checkedComponent(scope.taskId), checkedComponent(scope.roundId)];
  const root = path.resolve(scope.worktreesRoot ?? WORKTREES_DIR);
  return { repository, root, directory: path.join(root, ...parts), branchPrefix: `agent-run/${parts.join('/')}` };
}

async function registeredWorktrees(repoPath: string) {
  const data = await gitOutput(repoPath, ['worktree', 'list', '--porcelain', '-z']);
  return data.split('\0\0').filter(Boolean).map((record) => {
    const fields = record.split('\0');
    if (!fields[0].startsWith('worktree ')) throw new Error('Git 工作树登记格式异常');
    return {
      worktreePath: fields[0].slice('worktree '.length),
      branchRef: fields.find((field) => field.startsWith('branch '))?.slice('branch '.length),
      locked: fields.some((field) => field === 'locked' || field.startsWith('locked ')),
      detached: fields.includes('detached'),
    };
  });
}

async function addManagedWorktree(
  repoPath: string, root: string, directory: string, mode: string[], baselineSha: string, reclaimEmpty = false,
): Promise<fs.BigIntStats> {
  assertManagedPath(root, directory);
  const registrations = await registeredWorktrees(repoPath);
  const existing = fs.lstatSync(directory, { throwIfNoEntry: false });
  if ((existing && (!reclaimEmpty || !existing.isDirectory() || fs.readdirSync(directory).length)) ||
      registrations.some((entry) => samePath(entry.worktreePath, directory))) {
    throw new Error(`工作树路径或登记已存在，已停止新建：${displayManagedPath(directory)}`);
  }
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  if (!existing) fs.mkdirSync(directory);
  const reserved = fs.lstatSync(directory, { bigint: true });
  try {
    await gitExec(repoPath, ['worktree', 'add', ...mode, '--', directory, baselineSha]);
  } catch (cause) {
    assertManagedPath(root, directory);
    const current = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!existing && current?.isDirectory() && current.dev === reserved.dev && current.ino === reserved.ino &&
        fs.readdirSync(directory).length === 0 &&
        !(await registeredWorktrees(repoPath)).some((entry) => samePath(entry.worktreePath, directory))) {
      fs.rmdirSync(directory);
    } else if (current) {
      throw new Error(`创建 Git 工作树失败，无法核实遗留目录为空，已保留：${displayManagedPath(directory)}`, { cause });
    }
    throw cause;
  }
  return reserved;
}

async function branchBaseline(repoPath: string, revision: string): Promise<string> {
  return gitExec(repoPath, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`]);
}

// 归属凭据保存在 Git 的工作树登记目录中，不会出现在工人的工作区或提交里。
async function ownerFile(directory: string): Promise<string> {
  const gitDir = await gitExec(directory, ['rev-parse', '--absolute-git-dir']);
  const backlink = fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').replace(/\r?\n$/, '');
  if (!samePath(path.resolve(gitDir, backlink), path.join(directory, '.git'))) {
    throw new Error(`Git 工作树反向登记与现场不符：${displayManagedPath(directory)}`);
  }
  return path.join(gitDir, 'agent-hub-owner.json');
}

async function readOwner(directory: string): Promise<WorktreeOwner> {
  return JSON.parse(fs.readFileSync(await ownerFile(directory), 'utf8')) as WorktreeOwner;
}

async function writeOwner(directory: string, owner: WorktreeOwner): Promise<void> {
  fs.writeFileSync(await ownerFile(directory), JSON.stringify(owner), { encoding: 'utf8', flag: 'wx' });
}

function integrationOwnerRef(branchName: string): string {
  return `refs/agent-hub/bases/${branchName}`;
}

function integrationHeadRef(branchName: string): string {
  return `refs/agent-hub/heads/${branchName}`;
}

function isRoundIntegration(branchName: string): boolean {
  return /^agent-run\/[a-f0-9]{20}\/[\w-]+\/[\w-]+\/integration$/.test(branchName);
}

/** 集成分支和可信头必须同进同退。不能把基线之后的任意手工提交认作审查成果。 */
export async function integrationHead(repoPath: string, branch: string, expected?: string): Promise<string> {
  if (!isRoundIntegration(branch)) throw new Error('集成分支不属于受管轮次');
  const ref = integrationHeadRef(branch);
  const [head, recorded] = await Promise.all([
    branchBaseline(repoPath, `refs/heads/${branch}`),
    gitExec(repoPath, ['for-each-ref', '--format=%(objectname)', ref]),
  ]);
  if (!recorded) throw new Error('缺少集成头登记，无法确认历史分支的改动来源，请核对并重新审批方案');
  if (head !== recorded || (expected && recorded !== expected)) {
    throw new Error(`集成分支已偏离已审查提交，停止发布。登记 ${recorded}，实际 ${head}`);
  }
  return head;
}

function updateRoundRefs(repoPath: string, commands: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--no-replace-objects', ...NO_HOOKS, 'update-ref', '--no-deref', '--stdin'],
      { cwd: repoPath, windowsHide: true }, (error) => error ? reject(error) : resolve());
    child.stdin!.on('error', reject);
    child.stdin!.end(`${commands.join('\n')}\n`);
  });
}

export async function createRoundIntegration(
  scope: RoundScope, baseBranch: string, claim?: { approvedBase?: string | null; checkpoint?: string },
): Promise<RoundBranch> {
  return withRepoLock(scope.repoPath, async () => {
    if (claim && isRoundIntegration(baseBranch)) throw new Error('不能将受管集成分支用作其他任务的发布目标');
    const location = await roundLocation(scope);
    const branchName = `${location.branchPrefix}/integration`;
    const baselineSha = claim?.checkpoint
      ? await requireCommitSha(scope.repoPath, claim.checkpoint)
      : await branchBaseline(scope.repoPath, claim ? `refs/heads/${baseBranch}` : baseBranch);
    const ownerRef = integrationOwnerRef(branchName);
    const headRef = integrationHeadRef(branchName);
    assertManagedPath(location.root, location.directory);
    const previous = await gitExec(scope.repoPath, ['for-each-ref', '--format=%(refname)',
      integrationOwnerRef(location.branchPrefix), integrationHeadRef(location.branchPrefix), `refs/heads/${location.branchPrefix}`]);
    const registrations = await registeredWorktrees(scope.repoPath);
    const hasRegistration = registrations.some(({ worktreePath }) => {
      const relative = path.relative(location.directory, worktreePath);
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
    });
    // 三个引用原子创建成功但任务尚未登记时，只认领完全未推进、没有其他现场的同轮分支。
    if (claim && previous && !hasRegistration && !fs.existsSync(location.directory)) {
      const refs = previous.split(/\r?\n/);
      const owned = [ownerRef, headRef, `refs/heads/${branchName}`];
      if (refs.length === owned.length && owned.every((ref) => refs.includes(ref))) {
        const baseline = await branchBaseline(scope.repoPath, ownerRef);
        await integrationHead(scope.repoPath, branchName, baseline);
        if (claim.approvedBase && baseline !== claim.approvedBase) throw new Error('集成分支与获批基线不符，请重新审批');
        return { branchName, baselineSha: baseline };
      }
    }
    if (previous || hasRegistration || fs.lstatSync(location.directory, { throwIfNoEntry: false })) {
      throw new Error(`执行轮次的资源已存在，已停止新建：${scope.roundId}`);
    }
    if (claim?.approvedBase && claim.approvedBase !== baselineSha) throw new Error('目标分支已偏离获批基线，请重新审批');
    await updateRoundRefs(scope.repoPath, [
      ...(claim && !claim.checkpoint ? [`verify refs/heads/${baseBranch} ${baselineSha}`] : []),
      `create refs/heads/${branchName} ${baselineSha}`, `create ${ownerRef} ${baselineSha}`,
      `create ${headRef} ${baselineSha}`,
    ]);
    return { branchName, baselineSha };
  });
}

export async function createRoundWorktree(
  scope: RoundScope, subtaskId: string, baseBranch: string, claim = false,
): Promise<RoundWorktree> {
  return withRepoLock(scope.repoPath, async () => {
    const location = await roundLocation(scope);
    const key = checkedComponent(subtaskId);
    const branchName = `${location.branchPrefix}/workers/${key}`;
    const worktreePath = path.join(location.directory, 'workers', key);
    const baselineSha = await branchBaseline(scope.repoPath, baseBranch);
    const binding = { branchName, worktreePath, baselineSha };
    const owner: WorktreeOwner = {
      repository: location.repository, taskId: scope.taskId, roundId: scope.roundId, kind: 'worker', key, branchName, baselineSha,
    };
    const intent = `refs/agent-hub/creating/${branchName}`;
    const pending = claim ? await gitExec(scope.repoPath, ['for-each-ref', '--format=%(objectname)', intent]) : '';
    if (pending && pending !== baselineSha) throw new Error('中断现场与本次启动基线不符，已保留');
    if (await gitExec(scope.repoPath, ['for-each-ref', '--format=%(refname)', `refs/heads/${branchName}`])) {
      if (claim) {
        if (pending && !(await registeredWorktrees(scope.repoPath)).some((entry) =>
          entry.branchRef === `refs/heads/${branchName}` || samePath(entry.worktreePath, worktreePath))) {
          // Git 已建立分支但尚未登记工作树时，只能从原始分支和未占用目录继续。
          if (await branchBaseline(scope.repoPath, `refs/heads/${branchName}`) !== baselineSha) {
            throw new Error('中断的工人分支已偏离创建基线，已保留');
          }
          await addManagedWorktree(scope.repoPath, location.root, worktreePath, [], branchName, true);
        }
        // 工作树已登记而数据库尚未绑定。无凭据时，仅限有创建意图的原始干净现场补写归属。
        const { head } = await inspectRoundWorktree(scope, key, binding, 'worker', pending === baselineSha ? owner : undefined);
        if (head !== baselineSha) throw new Error('待认领的工人分支已有额外提交，已保留');
        await assertCleanWorktree(worktreePath);
        if (pending) await gitExec(scope.repoPath, ['update-ref', '--no-deref', '-d', intent, baselineSha]);
        return binding;
      }
      throw new Error(`子任务分支已存在，已停止新建：${branchName}`);
    }
    if (claim && !pending) await gitExec(scope.repoPath, ['update-ref', '--no-deref', intent, baselineSha, '']);
    await addManagedWorktree(scope.repoPath, location.root, worktreePath, ['-b', branchName], baselineSha, Boolean(pending));
    await writeOwner(worktreePath, owner);
    if (claim) await gitExec(scope.repoPath, ['update-ref', '--no-deref', '-d', intent, baselineSha]);
    return binding;
  });
}

async function inspectRoundWorktree(
  scope: RoundScope, key: string, binding: RoundWorktree, kind: WorktreeOwner['kind'], pendingOwner?: WorktreeOwner,
) {
  const location = await roundLocation(scope);
  const directory = path.join(location.directory, kind === 'worker' ? 'workers' : 'conflicts', checkedComponent(key));
  const branchName = kind === 'worker' ? `${location.branchPrefix}/workers/${key}` : '';
  if (!samePath(directory, binding.worktreePath) || binding.branchName !== branchName) {
    throw new Error('持久化工作树路径或分支与本仓库执行轮次不符');
  }
  assertManagedPath(location.root, directory);
  const records = await registeredWorktrees(scope.repoPath);
  const ref = branchName ? `refs/heads/${branchName}` : undefined;
  if (ref && records.some((record) => record.branchRef === ref && !samePath(directory, record.worktreePath))) {
    throw new Error(`分支在其他工作树检出，已保留：${branchName}`);
  }
  const registration = records.find((record) => samePath(directory, record.worktreePath));
  if (!registration || registration.locked || (ref ? registration.branchRef !== ref : !registration.detached)) {
    throw new Error(`工作树未登记、已锁定或检出身份不符：${displayManagedPath(directory)}`);
  }
  if (await repositoryDirectory(directory) !== location.repository ||
      !samePath(await gitExec(directory, ['rev-parse', '--show-toplevel']), directory)) {
    throw new Error(`工作树不属于预期仓库：${displayManagedPath(directory)}`);
  }
  if (pendingOwner && !fs.lstatSync(await ownerFile(directory), { throwIfNoEntry: false })) {
    if (await branchBaseline(directory, 'HEAD') !== pendingOwner.baselineSha) throw new Error('未登记的工人现场提交已变更');
    await assertCleanWorktree(directory);
    await writeOwner(directory, pendingOwner);
  }
  const owner = await readOwner(directory);
  if (owner.repository !== location.repository || owner.kind !== kind || owner.key !== key ||
      owner.roundId !== scope.roundId || owner.taskId !== scope.taskId || owner.branchName !== branchName ||
      owner.baselineSha !== binding.baselineSha) {
    throw new Error(`工作树归属或持久化基线与原始登记不符：${displayManagedPath(directory)}`);
  }
  const baseline = await requireCommitSha(directory, binding.baselineSha);
  const head = await gitExec(directory, ['rev-parse', 'HEAD']);
  await gitExec(directory, ['merge-base', '--is-ancestor', baseline, head]).catch((cause) => {
    throw new Error(`工作树提交已脱离启动基线：${displayManagedPath(directory)}`, { cause });
  });
  return { directory, head };
}

export async function resumeRoundWorktree(scope: RoundScope, subtaskId: string, binding: RoundWorktree): Promise<RoundWorktree> {
  return withRepoLock(scope.repoPath, async () => {
    await inspectRoundWorktree(scope, subtaskId, binding, 'worker');
    return { ...binding };
  });
}

function preserved(error: unknown): CleanupResult {
  return { removed: false, reason: `已保留现场：${error instanceof Error ? error.message : String(error)}` };
}

async function cleanRoundWorktree(
  scope: RoundScope, key: string, binding: RoundWorktree, kind: WorktreeOwner['kind']
): Promise<CleanupResult> {
  const { directory, head } = await inspectRoundWorktree(scope, key, binding, kind);
  await assertCleanWorktree(directory);
  const ignored = await gitOutput(directory, [
    'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z',
  ]);
  if (ignored) throw new Error(`工作区含被忽略的文件：${displayManagedPath(directory)}`);
  await gitExec(scope.repoPath, ['worktree', 'remove', '--', directory]);
  if (binding.branchName) {
    try {
      await removeRoundBranch(scope.repoPath, binding.branchName, head);
    } catch (error) {
      return { removed: false, reason: `工作树已清理，分支已保留：${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { removed: true, reason: '已清理本轮工作树' };
}

async function removeRoundBranch(repoPath: string, branchName: string, expectedSha: string, otherRefs: string[] = []): Promise<void> {
  const ref = `refs/heads/${branchName}`;
  if ((await registeredWorktrees(repoPath)).some((item) => item.branchRef === ref)) {
    throw new Error(`分支仍在工作树检出，已保留：${branchName}`);
  }
  await updateRoundRefs(repoPath, [`delete ${ref} ${expectedSha}`, ...otherRefs]);
}

export function cleanupRoundWorktree(scope: RoundScope, subtaskId: string, binding: RoundWorktree): Promise<CleanupResult> {
  return withRepoLock(scope.repoPath, () => cleanRoundWorktree(scope, subtaskId, binding, 'worker')).catch(preserved);
}

async function inspectIntegration(scope: RoundScope, binding: RoundBranch): Promise<string> {
  const { branchPrefix } = await roundLocation(scope);
  const branch = `${branchPrefix}/integration`;
  const baseline = await gitExec(scope.repoPath, ['rev-parse', '--verify', integrationOwnerRef(branch)]);
  if (branch !== binding.branchName || baseline !== binding.baselineSha) throw new Error('集成分支归属或基线不符');
  const head = await integrationHead(scope.repoPath, branch);
  await gitExec(scope.repoPath, ['merge-base', '--is-ancestor', baseline, head]);
  return head;
}

export function resumeRoundIntegration(scope: RoundScope, binding: RoundBranch): Promise<string> {
  return withRepoLock(scope.repoPath, () => inspectIntegration(scope, binding));
}

export function cleanupRoundIntegration(scope: RoundScope, binding: RoundBranch): Promise<CleanupResult> {
  return withRepoLock(scope.repoPath, async () => {
    const head = await inspectIntegration(scope, binding);
    await removeRoundBranch(scope.repoPath, binding.branchName, head, [
      `delete ${integrationOwnerRef(binding.branchName)} ${binding.baselineSha}`,
      `delete ${integrationHeadRef(binding.branchName)} ${head}`,
    ]);
    return { removed: true, reason: '已清理本轮集成分支' };
  }).catch(preserved);
}

export async function createWorktree(
  repoPath: string, _repoName: string, taskId: string, subtaskId: string, baseBranch: string, branchName?: string
): Promise<RoundWorktree> {
  if (branchName) throw new Error('恢复已有分支需要执行轮次与持久化基线，请使用同轮恢复接口');
  return createRoundWorktree({ repoPath, taskId, roundId: createRoundId() }, subtaskId, baseBranch);
}

export async function getChangedFiles(worktreePath: string): Promise<string[]> {
  const stdout = await gitOutput(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  const fields = stdout.split('\0');
  const files = new Set<string>();
  for (let i = 0; i < fields.length - 1; i++) {
    const record = fields[i];
    files.add(record.slice(3));
    if (/[RC]/.test(record.slice(0, 2))) files.add(fields[++i]);
  }
  return [...files];
}

function normalizeOwnedPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/\*\*$/, '').replace(/\/\*$/, '').replace(/^\/+/, '');
}

export function checkOwnedPaths(changedFiles: string[], ownedPaths: string[]): string[] {
  if (!ownedPaths || ownedPaths.length === 0) {
    return [...changedFiles];
  }
  const normalizedPrefixes = ownedPaths.map(normalizeOwnedPath);
  // Git 的路径分隔符统一为正斜杠；文件名中的反斜杠在 Unix 上是普通字符。
  return changedFiles.filter((file) => !normalizedPrefixes.some((prefix) =>
    file === prefix || file.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
  ));
}

const patchOptions = [
  '--patch-with-stat', '--binary', '--full-index', '--no-ext-diff', '--no-textconv',
  '--no-color', '--no-relative', '--ignore-submodules=none', '--find-renames',
];

export async function getWorktreeDiff(worktreePath: string, baseBranch: string): Promise<string> {
  const base = await gitExec(worktreePath, ['rev-parse', '--verify', '--end-of-options', `${baseBranch}^{commit}`]);
  await gitExec(worktreePath, ['add', '-A']);
  return gitOutput(worktreePath, ['-c', 'core.quotepath=false', 'diff', '--cached', ...patchOptions, base, '--']);
}

async function requireCommitSha(repoPath: string, sha: string): Promise<string> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)
    || await gitExec(repoPath, ['rev-parse', '--verify', `${sha}^{commit}`]) !== sha) {
    throw new Error(`必须提供仓库中完整的提交 SHA：${sha}`);
  }
  return sha;
}

function foldPathCase(file: string): string {
  return file.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function repositoryIgnoresCase(repoPath: string): Promise<boolean> {
  return gitExec(repoPath, ['config', '--local', '--type=bool', '--get', 'core.ignoreCase'])
    .then((value) => value === 'true', () => false);
}

async function uniqueTrackedPaths(repoPath: string, sha: string, keys: Set<string>) {
  const names = await gitOutput(repoPath, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', sha]);
  const unique = new Map<string, string | null>();
  for (const file of names.split('\0')) {
    const key = foldPathCase(file);
    if (keys.has(key)) unique.set(key, unique.has(key) ? null : file);
  }
  return unique;
}

/** 为工人提供基线中的实际文件名，已批准范围仍用于最终审查。 */
export async function resolveWorkerOwnedPaths(repoPath: string, baselineSha: string, ownedPaths: string[]) {
  const keys = new Set(ownedPaths.filter((file) => !/[/*]$/.test(file)).map(normalizeOwnedPath).map(foldPathCase));
  if (!keys.size || !await repositoryIgnoresCase(repoPath)) return ownedPaths;
  const tracked = await uniqueTrackedPaths(repoPath, await requireCommitSha(repoPath, baselineSha), keys);
  return ownedPaths.map((file) => /[/*]$/.test(file) ? file : tracked.get(foldPathCase(normalizeOwnedPath(file))) ?? file);
}

async function checkTrackedPathCase(
  repoPath: string, baselineSha: string, reviewedSha: string, violations: string[], ownedPaths: string[],
): Promise<string[]> {
  // 只兼容精确文件范围中的大小写笔误，目录前缀、增删、改名仍按 Git 原始路径校验。
  const approvedFiles = new Set(ownedPaths.filter((file) => !/[/*]$/.test(file)).map(normalizeOwnedPath));
  const approvedKeys = new Set([...approvedFiles].map(foldPathCase));
  const candidates = violations.filter((file) => approvedKeys.has(foldPathCase(file)));
  if (!candidates.length || !await repositoryIgnoresCase(repoPath)) return violations;

  const keys = new Set(candidates.map(foldPathCase));
  const trees = await Promise.all([baselineSha, reviewedSha].map((sha) => uniqueTrackedPaths(repoPath, sha, keys)));
  return violations.filter((file) => {
    const key = foldPathCase(file);
    return !trees.every((tree) => tree.get(key) === file);
  });
}

export class OwnedPathViolation extends Error {
  constructor(readonly paths: string[], readonly commit: string) {
    super(`检测到越界修改文件：${paths.join('、')}`);
  }
}

/** 通过临时索引读取当前工作树的文件树，保留原暂存区和未提交进展。 */
export async function readWorktreeTree(worktreePath: string): Promise<string> {
  await assertNoGitOperation(worktreePath);
  const source = await gitExec(worktreePath, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-hub-scope-'));
  const index = path.join(directory, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    try {
      await fs.promises.copyFile(source, index);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await gitOutput(worktreePath, ['read-tree', 'HEAD'], env);
    }
    await gitOutput(worktreePath, ['add', '-A'], env);
    return (await gitOutput(worktreePath, ['write-tree'], env)).trim();
  } finally {
    await fs.promises.rm(index, { force: true });
    await fs.promises.rm(`${index}.lock`, { force: true });
    await fs.promises.rmdir(directory);
  }
}

/** 保留返工前后的原始提交，供追溯但不进入集成分支。 */
export async function preserveScopeHistory(worktreePath: string, sha: string): Promise<void> {
  await requireCommitSha(worktreePath, sha);
  await gitExec(worktreePath, ['update-ref', `refs/agent-hub/scope-repair/${sha}`, sha]);
}

/** 对两个固定提交之间的实际引入内容做审查，也可用目标父提交复核解冲突结果。 */
export async function reviewCommit(repoPath: string, baselineSha: string, reviewedSha: string, ownedPaths: string[]) {
  await requireCommitSha(repoPath, baselineSha);
  await requireCommitSha(repoPath, reviewedSha);
  await gitExec(repoPath, ['merge-base', '--is-ancestor', baselineSha, reviewedSha]).catch((cause) => {
    throw new Error(`无法确认审查提交 ${reviewedSha} 继承启动基线 ${baselineSha}`, { cause });
  });
  // 关闭改名折叠后，改名自然展开成删除和新增；两端路径均参与权限检查。
  const names = await gitOutput(repoPath, ['diff', '--name-only', '-z', '--no-relative', '--no-renames',
    '--ignore-submodules=none', baselineSha, reviewedSha, '--']);
  const changedFiles = names.split('\0').filter(Boolean);
  const outsideScope = checkOwnedPaths(changedFiles, ownedPaths);
  const violations = outsideScope.length
    ? await checkTrackedPathCase(repoPath, baselineSha, reviewedSha, outsideScope, ownedPaths)
    : outsideScope;
  if (violations.length > 0) throw new OwnedPathViolation(violations, reviewedSha);
  const diffText = await gitOutput(repoPath, ['-c', 'core.quotepath=false', 'diff', ...patchOptions, baselineSha, reviewedSha, '--']);
  return { reviewedSha, changedFiles, diffText };
}

/** 工人退出后，将剩余工作区内容并入当前历史，审查启动基线到最终提交的完整差异。 */
export async function finalizeWorktreeReview(
  worktreePath: string, baselineSha: string, ownedPaths: string[], message = '收口子任务改动', repaired = false,
) {
  return withRepoLock(worktreePath, async () => {
    await requireCommitSha(worktreePath, baselineSha);
    await assertNoGitOperation(worktreePath);
    await gitExec(worktreePath, ['add', '-A']);
    const indexTree = await gitExec(worktreePath, ['write-tree']);
    if (indexTree !== await gitExec(worktreePath, ['rev-parse', 'HEAD^{tree}'])) {
      await gitExec(worktreePath, ['commit', '-m', message]);
    }
    await assertCleanWorktree(worktreePath);
    const reviewedSha = await gitExec(worktreePath, ['rev-parse', 'HEAD']);
    const review = await reviewCommit(worktreePath, baselineSha, reviewedSha, ownedPaths);
    if (!repaired || reviewedSha === baselineSha) return review;

    // 只发布通过复核的文件树，避免已撤销的越界改动随中间提交进入目标历史。
    const tree = await gitExec(worktreePath, ['rev-parse', `${reviewedSha}^{tree}`]);
    const cleanSha = await gitExec(worktreePath, ['commit-tree', tree, '-p', baselineSha, '-m', message]);
    await preserveScopeHistory(worktreePath, reviewedSha);
    await gitExec(worktreePath, ['update-ref', 'HEAD', cleanSha, reviewedSha]);
    return { ...review, reviewedSha: cleanSha };
  });
}

export async function commitWorktreeChanges(worktreePath: string, message: string): Promise<string | null> {
  const changed = await getChangedFiles(worktreePath);
  if (changed.length === 0) {
    return null;
  }
  await gitExec(worktreePath, ['add', '-A']);
  await gitExec(worktreePath, ['commit', '-m', message]);
  return await gitExec(worktreePath, ['rev-parse', '--short', 'HEAD']);
}

const repoLocks = new Map<string, Promise<unknown>>();

async function withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const key = await repositoryDirectory(repoPath);
  const prev = repoLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  repoLocks.set(key, next);
  next
    .finally(() => {
      if (repoLocks.get(key) === next) {
        repoLocks.delete(key);
      }
    })
    .catch(() => {});
  return next;
}

async function assertInspectableWorktree(worktreePath: string): Promise<void> {
  await assertNoGitOperation(worktreePath);
  const entries = await gitOutput(worktreePath, ['ls-files', '-v', '-z']);
  if (entries.split('\0').some((entry) => /^[a-zS] /.test(entry))) {
    throw new Error(`索引中存在跳过工作区检查的文件，已保留现场：${displayManagedPath(worktreePath)}`);
  }
}

export async function assertCleanWorktree(worktreePath: string, includeIgnored = false): Promise<void> {
  await assertInspectableWorktree(worktreePath);
  if (await gitOutput(worktreePath, ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none',
    ...(includeIgnored ? ['--ignored=matching'] : [])])) {
    throw new Error(`工作区有未提交改动，已暂停切换、校验或合并：${displayManagedPath(worktreePath)}`);
  }
}

async function assertUnchangedTrackedFiles(worktreePath: string): Promise<void> {
  await assertInspectableWorktree(worktreePath);
  for (const [area, options] of [['工作区', []], ['暂存区', ['--cached']]] as const) {
    await gitExec(worktreePath, ['-c', 'core.fsmonitor=false', 'diff', ...options, '--quiet',
      '--no-ext-diff', '--ignore-submodules=untracked', 'HEAD', '--']).catch((cause) => {
      if (cause?.code !== 1) throw cause;
      throw new Error(`校验后${area}的跟踪内容已变更：${displayManagedPath(worktreePath)}`, { cause });
    });
  }
}

async function assertNoGitOperation(worktreePath: string): Promise<void> {
  const gitDir = await gitExec(worktreePath, ['rev-parse', '--absolute-git-dir']);
  const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START'];
  if (operations.some((name) => fs.existsSync(path.join(gitDir, name)))) {
    throw new Error(`工作树有尚未完成的 Git 操作：${displayManagedPath(worktreePath)}`);
  }
}

async function hasMergeHead(worktreePath: string): Promise<boolean> {
  const mergeHead = await gitExec(worktreePath, ['rev-parse', '--git-path', 'MERGE_HEAD']);
  return fs.existsSync(path.resolve(worktreePath, mergeHead));
}

async function getUnmergedFiles(worktreePath: string): Promise<string[]> {
  const files = await gitOutput(worktreePath, ['diff', '--name-only', '--diff-filter=U', '-z']);
  return files.split('\0').filter(Boolean);
}

async function checkoutCleanBranch(repoPath: string, branchName: string): Promise<void> {
  await assertCleanWorktree(repoPath);
  const currentBranch = await gitExec(repoPath, ['branch', '--show-current']);
  if (currentBranch !== branchName) {
    await gitExec(repoPath, ['switch', '--no-guess', '--', branchName]);
  }
}

/** 在独立工作树合入固定提交，安全清理后再按预期旧值快进目标分支。 */
export async function mergeBranchInto(repoPath: string, sourceBranch: string, targetBranch: string, reviewedSha?: string): Promise<string> {
  const targetSha = await gitExec(repoPath, ['show-ref', '--verify', '--hash', '--', `refs/heads/${targetBranch}`]);
  if (isRoundIntegration(targetBranch)) await integrationHead(repoPath, targetBranch, targetSha);
  const source = reviewedSha === undefined
    ? await gitExec(repoPath, ['show-ref', '--verify', '--hash', '--', `refs/heads/${sourceBranch}`])
    : await requireCommitSha(repoPath, reviewedSha);
  const root = path.resolve(WORKTREES_DIR);
  const repository = await repositoryDirectory(repoPath);
  const cwd = path.join(root, repositoryKey(repository), 'merges', randomUUID());
  const created = await addManagedWorktree(repoPath, root, cwd, ['--detach'], targetSha);

  async function assertMergeWorktree(): Promise<void> {
    assertManagedPath(root, cwd);
    const current = fs.lstatSync(cwd, { bigint: true });
    const registered = (await registeredWorktrees(repoPath)).find((entry) => samePath(entry.worktreePath, cwd));
    if (!current.isDirectory() || current.dev !== created.dev || current.ino !== created.ino ||
        !registered?.detached || registered.locked || await repositoryDirectory(cwd) !== repository ||
        !samePath(await gitExec(cwd, ['rev-parse', '--show-toplevel']), cwd)) {
      throw new Error(`合并工作树的目录身份、登记或仓库归属不符：${displayManagedPath(cwd)}`);
    }
    await ownerFile(cwd);
  }

  let mergedSha: string;
  let failure: { error: unknown } | undefined;
  try {
    await assertMergeWorktree();
    if (await gitExec(cwd, ['rev-parse', 'HEAD']) !== targetSha) {
      throw new Error(`合并工作树的起始提交与预期目标不符：${displayManagedPath(cwd)}`);
    }
    try {
      await gitExec(cwd, ['-c', 'rerere.enabled=false', 'merge', '--no-ff', '--commit', '--no-squash',
        '-m', `合并 ${sourceBranch} 到 ${targetBranch}`, '--', source]);
    } catch (error) {
      const conflictFiles = await getUnmergedFiles(cwd).catch((cause: unknown) => {
        throw new Error(`无法读取合并工作树中的未合并文件：${displayManagedPath(cwd)}（${cause}）`, { cause: error });
      });
      if (conflictFiles.length > 0) {
        throw new GitMergeConflictError(sourceBranch, targetBranch, conflictFiles);
      }
      throw error;
    }
    mergedSha = await gitExec(cwd, ['rev-parse', 'HEAD']);
    await gitExec(cwd, ['merge-base', '--is-ancestor', targetSha, mergedSha]);
    await gitExec(cwd, ['merge-base', '--is-ancestor', source, mergedSha]);
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      await assertMergeWorktree();
      if (process.platform === 'win32') assertNoWorktreeDirLinks(cwd, '合并现场');
      // 本次合并可能留下冲突索引，核实现场归属后仅移除本次工作树。
      await gitExec(repoPath, ['worktree', 'remove', '--force', '--', cwd]);
    } catch (cleanupError) {
      const original = failure?.error;
      const reason = failure ? `${original instanceof Error ? original.message : String(original)}\n` : '';
      throw new Error(`${reason}合并工作树清理失败：${displayManagedPath(cwd)}（${cleanupError}）`, {
        cause: failure ? original : cleanupError,
      });
    }
  }
  await fastForwardExpected(repoPath, targetBranch, targetSha, mergedSha);
  return mergedSha;
}

export interface ConflictRoundOptions {
  roundId: string;
  worktreesRoot?: string;
  sourceCommit?: string;
  targetCommit?: string;
}

export async function prepareConflictWorktree(
  repoPath: string,
  _repoName: string,
  taskId: string,
  sourceBranch: string,
  targetBranch: string,
  options: ConflictRoundOptions = { roundId: createRoundId() }
): Promise<ConflictWorktree> {
  const scope = { repoPath, taskId, roundId: options.roundId, worktreesRoot: options.worktreesRoot };
  return withRepoLock(repoPath, async () => {
    const location = await roundLocation(scope);
    const key = createHash('sha256').update(JSON.stringify([sourceBranch, targetBranch])).digest('hex').slice(0, 20);
    const worktreePath = path.join(location.directory, 'conflicts', key);
    const sourceCommit = options.sourceCommit === undefined
      ? await branchBaseline(repoPath, `refs/heads/${sourceBranch}`) : await requireCommitSha(repoPath, options.sourceCommit);
    const targetCommit = options.targetCommit === undefined
      ? await branchBaseline(repoPath, `refs/heads/${targetBranch}`) : await requireCommitSha(repoPath, options.targetCommit);
    await addManagedWorktree(repoPath, location.root, worktreePath, ['--detach'], sourceCommit);
    await writeOwner(worktreePath, {
      repository: location.repository, taskId, roundId: options.roundId, key, kind: 'conflict', branchName: '', baselineSha: sourceCommit,
    });

    let conflictFiles: string[] = [];
    try {
      await gitExec(worktreePath, ['-c', 'rerere.enabled=false', 'merge', '--no-ff', '-m', `合并 ${targetBranch} 以解决冲突`, targetCommit]);
    } catch (error) {
      conflictFiles = await getUnmergedFiles(worktreePath);
      if (conflictFiles.length === 0) {
        const result = await cleanRoundWorktree(scope, key, { worktreePath, baselineSha: sourceCommit, branchName: '' }, 'conflict')
          .catch(preserved);
        throw new Error(`创建解冲突现场失败，${result.reason}`, { cause: error });
      }
    }
    return { worktreePath, sourceCommit, targetCommit, conflictFiles };
  });
}

function hasConflictMarkers(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const content = fs.readFileSync(filePath, 'utf8');
  return /^(<{7}|={7}|>{7})(?: |$)/m.test(content);
}

export async function verifyConflictResolution(worktree: ConflictWorktree): Promise<string> {
  const { worktreePath, sourceCommit, targetCommit } = worktree;
  const unmerged = await getUnmergedFiles(worktreePath);
  if (unmerged.length > 0 || (await hasMergeHead(worktreePath))) {
    // 沙箱内 CLI 通常无权写主仓库 .git/worktrees 索引，确认文件已清除冲突标记后由宿主后端代为暂存并完成合并提交。
    const stillMarked = unmerged.filter((rel) => hasConflictMarkers(path.join(worktreePath, rel)));
    if (stillMarked.length > 0) {
      throw new Error(`解冲突工作树仍有未清除的冲突标记：${stillMarked.join(', ')}`);
    }
    await gitExec(worktreePath, ['add', '-A']);
    await gitExec(worktreePath, ['commit', '--no-edit']);
  }
  if ((await getUnmergedFiles(worktreePath)).length > 0) {
    throw new Error('解冲突工作树仍有未解决的文件');
  }
  await assertCleanWorktree(worktreePath);
  const resolvedCommit = await gitExec(worktreePath, ['rev-parse', 'HEAD']);
  for (const commit of [sourceCommit, targetCommit]) {
    await gitExec(worktreePath, ['merge-base', '--is-ancestor', commit, resolvedCommit]).catch((cause) => {
      throw new Error('解冲突提交必须保留源分支和目标分支的提交历史', { cause });
    });
  }
  try {
    await gitOutput(worktreePath, ['diff', '--check', sourceCommit, resolvedCommit], { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' });
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 2 || !('stdout' in error) || typeof error.stdout !== 'string') {
      throw error;
    }
    if (/: leftover conflict marker\.?\r?$/m.test(error.stdout)) {
      throw new Error(`解冲突提交仍有冲突标记：\n${error.stdout.trim()}`);
    }
    // diff --check 也会报告空白错误，交由仓库校验流程处理。
  }
  return resolvedCommit;
}

export async function advanceConflictSource(
  repoPath: string,
  sourceBranch: string,
  sourceCommit: string,
  resolvedCommit: string,
  signal?: AbortSignal,
  integration?: { branch: string; sha: string },
): Promise<void> {
  await fastForwardExpected(repoPath, sourceBranch, sourceCommit, resolvedCommit, signal, integration);
}

export async function removeWorktree(
  repoPath: string, worktreePath: string, strict = false, worktreesRoot = WORKTREES_DIR
): Promise<CleanupResult> {
  const cleanup = withRepoLock(repoPath, async () => {
    assertManagedPath(worktreesRoot, worktreePath);
    const registration = (await registeredWorktrees(repoPath)).find((record) => samePath(record.worktreePath, worktreePath));
    if (!registration) throw new Error(`目录未在本仓库登记：${displayManagedPath(worktreePath)}`);
    const owner = await readOwner(worktreePath);
    if (owner.kind !== 'worker' && owner.kind !== 'conflict') throw new Error('工作树缺少有效的轮次归属');
    return cleanRoundWorktree(
      { repoPath, worktreesRoot, taskId: owner.taskId, roundId: owner.roundId }, owner.key,
      { worktreePath, baselineSha: owner.baselineSha, branchName: owner.branchName }, owner.kind
    );
  });
  return strict ? cleanup : cleanup.catch(preserved);
}

export function runVerifyCommand(
  cwd: string,
  command: string,
  onLog: (level: 'stdout' | 'stderr', text: string) => void,
  branchName: string
): Promise<{ ok: boolean; output: string }> {
  return withRepoLock(cwd, async () => {
    await checkoutCleanBranch(cwd, branchName);
    return runVerifyProcess(cwd, command, onLog);
  });
}

interface VerifyResult {
  ok: boolean;
  output: string;
  exitCode: number | null;
  aborted?: boolean;
}

function runVerifyProcess(
  cwd: string,
  command: string,
  onLog: (level: 'stdout' | 'stderr', text: string) => void,
  signal?: AbortSignal,
): Promise<VerifyResult> {
  if (signal?.aborted) return Promise.resolve({ ok: false, output: '', exitCode: null, aborted: true });

  return new Promise((resolve) => {
    const windows = process.platform === 'win32';
    const child = spawn(windows ? process.env.ComSpec || 'cmd.exe' : '/bin/sh', windows ? ['/d', '/s', '/c', command] : ['-c', command], {
      cwd,
      windowsHide: true,
      detached: !windows,
      env: process.env,
    });
    let combined = '';
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      terminateChildProcess(child, true);
    };
    const finish = (exitCode: number | null, error?: Error) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(aborted
        ? { ok: false, output: combined, exitCode, aborted: true }
        : { ok: exitCode === 0, exitCode, output: error ? `${combined}\n${error.message}` : combined });
    };
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      combined += text;
      onLog('stdout', text);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      combined += text;
      onLog('stderr', text);
    });
    child.on('close', (code) => finish(code));
    child.on('error', (err) => finish(null, err));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** 表示用户主动暂停候选校验或发布。 */
export class ExecutionPausedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutionPausedError';
  }
}

function assertExecutionActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ExecutionPausedError('验收校验已手动暂停');
}

interface CandidateOptions {
  targetBranch: string;
  integrationBranch: string;
  targetSha: string;
  integrationSha: string;
  verifyCommand?: string;
  onCandidate?: (cwd: string, sha: string) => Promise<void>;
  onVerification?: (sha: string, result: VerifyResult) => void;
  onLog?: (level: 'stdout' | 'stderr', text: string) => void;
  worktreesRoot?: string;
  signal?: AbortSignal;
}

/** 防止两棵树的切换覆盖本地忽略文件，包括目录与文件相互替换的情况。 */
async function checkCheckoutCollisions(cwd: string, from: string, to: string): Promise<void> {
  const local = await gitOutput(cwd, ['ls-files', '--others', '--directory', '--no-empty-directory', '-z']);
  if (!local) return;
  const additions = await gitOutput(cwd, ['diff', '--name-only', '--diff-filter=AT', '--no-renames', '-z', from, to, '--']);
  const paths = (list: string) => new Set(list.split('\0').filter(Boolean).map((name) => {
    const file = name.replace(/\/$/, '');
    return process.platform === 'win32' || process.platform === 'darwin' ? file.toLowerCase() : file;
  }));
  const localPaths = paths(local);
  const addedPaths = paths(additions);
  function checkParents(files: Set<string>, others: Set<string>): void {
    for (const file of files) {
      let name = file;
      while (name) {
        if (others.has(name)) throw new Error(`快进可能覆盖本地文件，已保留现场：${file}`);
        const slash = name.lastIndexOf('/');
        if (slash < 0) break;
        name = name.slice(0, slash);
      }
    }
  }
  checkParents(localPaths, addedPaths);
  checkParents(addedPaths, localPaths);
}

/** 先锁定目标的预期旧值，再更新检出文件和索引，最后提交同一笔引用事务。 */
async function advanceCheckout(
  cwd: string, ref: string, expected: string, commit: string, updates: string[], signal?: AbortSignal,
): Promise<void> {
  assertExecutionActive(signal);
  const child = spawn('git', ['--no-replace-objects', ...NO_HOOKS,
    'update-ref', '--no-deref', '--stdin'], { cwd, windowsHide: true });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostic += chunk; });
  child.stdin.on('error', (error) => { diagnostic += error.message; });
  const done = new Promise<boolean>((resolve) => {
    child.once('error', (error) => { diagnostic += error.message; resolve(false); });
    child.once('close', (code) => resolve(code === 0));
  });
  const replies = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const switchTree = (from: string, to: string) => gitExec(cwd, ['read-tree', '--recurse-submodules', '-u', '-m', from, to]);
  let switched = false;
  try {
    child.stdin.write(`start\n${updates.join('\n')}\nprepare\n`);
    for (const reply of ['start: ok', 'prepare: ok']) {
      if ((await replies.next()).value !== reply) throw new Error(`无法锁定目标分支的预期提交：${ref} ${diagnostic}`);
    }
    if (await gitExec(cwd, ['symbolic-ref', 'HEAD']) !== ref) throw new Error(`目标工作树已切换分支：${displayManagedPath(cwd)}`);
    await assertCleanWorktree(cwd);
    await checkCheckoutCollisions(cwd, expected, commit);
    assertExecutionActive(signal);
    await switchTree(expected, commit);
    switched = true;
    assertExecutionActive(signal);
    child.stdin.end('commit\n');
    if (!await done) throw new Error(`提交快进事务失败：${ref} ${diagnostic}`);
  } catch (error) {
    // 未提交的事务在输入关闭时自动中止；如索引已经切换，则用同一组固定树恢复。
    if (!child.stdin.writableEnded) child.stdin.end();
    await done;
    if (switched && await gitExec(cwd, ['rev-parse', 'HEAD']) === expected) await switchTree(commit, expected);
    throw error;
  }
  if (await gitExec(cwd, ['symbolic-ref', 'HEAD']) !== ref || await gitExec(cwd, ['rev-parse', 'HEAD']) !== commit) {
    throw new Error(`快进后目标工作树与预期提交不符：${displayManagedPath(cwd)}`);
  }
  await assertCleanWorktree(cwd);
}

async function fastForwardExpected(
  repoPath: string, branch: string, expected: string, commit: string, signal?: AbortSignal,
  integration?: { branch: string; sha: string },
): Promise<void> {
  assertExecutionActive(signal);
  if (integration && isRoundIntegration(branch)) throw new Error('发布目标不能是受管集成分支');
  const ref = `refs/heads/${branch}`;
  await gitExec(repoPath, ['check-ref-format', ref]);
  await requireCommitSha(repoPath, expected);
  await requireCommitSha(repoPath, commit);
  await gitExec(repoPath, ['merge-base', '--is-ancestor', expected, commit]);
  await withRepoLock(repoPath, async () => {
    const identity = await gitExec(repoPath, ['for-each-ref', '--format=%(refname)%00%(symref)', ref]);
    if (identity !== ref + '\0') throw new Error(`目标必须是已存在的直接分支引用：${ref}`);
    if (await gitExec(repoPath, ['rev-parse', '--verify', ref]) !== expected) {
      throw new Error(`目标分支 ${branch} 已偏离预期提交 ${expected}，请重新生成候选`);
    }
    const updates = [`update ${ref} ${commit} ${expected}`];
    if (isRoundIntegration(branch)) {
      await integrationHead(repoPath, branch, expected);
      updates.push(`update ${integrationHeadRef(branch)} ${commit} ${expected}`);
    }
    if (integration) {
      await integrationHead(repoPath, integration.branch, integration.sha);
      // 发布事务同时锁定集成头和目标旧值，排除验收与落地之间的手工推进。
      updates.push(`verify refs/heads/${integration.branch} ${integration.sha}`,
        `verify ${integrationHeadRef(integration.branch)} ${integration.sha}`);
    }
    const checkouts = (await registeredWorktrees(repoPath)).filter((entry) => entry.branchRef === ref);
    if (checkouts.length > 1) throw new Error(`目标分支 ${branch} 有多个检出现场，无法安全快进`);
    if (checkouts.length === 0) {
      assertExecutionActive(signal);
      await updateRoundRefs(repoPath, updates);
      return;
    }
    const cwd = checkouts[0].worktreePath;
    if (await repositoryDirectory(cwd) !== await repositoryDirectory(repoPath) ||
        !samePath(await gitExec(cwd, ['rev-parse', '--show-toplevel']), cwd)) {
      throw new Error(`目标工作树的仓库归属与登记不符：${displayManagedPath(cwd)}`);
    }
    await advanceCheckout(cwd, ref, expected, commit, updates, signal);
  });
}

// 在候选中装配现有依赖。npm 工作区包指回候选源码，避免从主仓库加载旧实现。
async function mountCandidateDependencies(repoPath: string, candidate: string, cleanup: (() => void)[]): Promise<void> {
  if (await gitExec(repoPath, ['rev-parse', '--is-bare-repository']) === 'true') return;
  const sourceRoot = fs.realpathSync(await gitExec(repoPath, ['rev-parse', '--show-toplevel']));
  const sourceRoots = [sourceRoot];
  const main = (await registeredWorktrees(repoPath))[0]?.worktreePath;
  if (main && fs.existsSync(main) && !samePath(main, sourceRoot) &&
      await repositoryDirectory(main) === await repositoryDirectory(sourceRoot)) {
    sourceRoots.push(fs.realpathSync(main));
  }
  const candidateRoot = fs.realpathSync(candidate);
  const packages = await gitOutput(candidate, ['ls-files', '-z', '--', ':(glob)**/package.json']);
  const packageDirs = new Set(['.', ...packages.split('\0').filter(Boolean).map((file) => path.dirname(file))]);
  function remember(dest: string, remove: () => void): void {
    const parent = fs.realpathSync(path.dirname(dest));
    const created = fs.lstatSync(dest, { bigint: true });
    cleanup.push(() => {
      const current = fs.lstatSync(dest, { bigint: true, throwIfNoEntry: false });
      if (!current) return;
      if (current.ino !== created.ino || current.dev !== created.dev ||
          !samePath(fs.realpathSync(path.dirname(dest)), parent)) {
        throw new Error(`校验期间依赖入口的归属已改变：${displayManagedPath(dest)}`);
      }
      remove();
    });
  }
  function project(source: string, dest: string): void {
    fs.mkdirSync(dest);
    remember(dest, () => {
      if (!fs.readdirSync(dest).length) fs.rmdirSync(dest);
    });
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const src = path.join(source, entry.name);
      const dst = path.join(dest, entry.name);
      // Vite 与编译器的临时写入留在候选目录内。
      if (entry.name === '.vite-temp' || entry.name === '.vite' || entry.name === '.cache') continue;
      if (entry.isDirectory() && (entry.name.startsWith('@') || entry.name === '.bin')) {
        project(src, dst);
        continue;
      }
      const real = fs.realpathSync(src);
      const workspace = sourceRoots.map((root) => path.relative(root, real)).find((relative) =>
        !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..' && !relative.split(path.sep).includes('node_modules'));
      const target = workspace === undefined ? real : path.join(candidateRoot, workspace);
      if (!fs.existsSync(target)) continue;
      if (fs.statSync(target).isDirectory()) {
        fs.symlinkSync(target, dst, process.platform === 'win32' ? 'junction' : 'dir');
        remember(dst, () => fs.unlinkSync(dst));
      } else if (entry.isSymbolicLink() && process.platform !== 'win32') {
        fs.symlinkSync(target, dst);
        remember(dst, () => fs.unlinkSync(dst));
      } else {
        fs.copyFileSync(target, dst);
        remember(dst, () => {
          if (fs.readFileSync(dst).equals(fs.readFileSync(target))) fs.unlinkSync(dst);
        });
      }
    }
  }
  for (const relative of packageDirs) {
    const dest = path.join(candidateRoot, relative, 'node_modules');
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
    const source = sourceRoots.map((root) => path.join(root, relative, 'node_modules'))
      .find((entry) => fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory());
    if (source) project(source, dest);
  }
}

// Git for Windows 递归删除工作树时可能进入目录联接，保留仍含目录链接的现场。
function assertNoWorktreeDirLinks(directory: string, label: string): void {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      assertNoWorktreeDirLinks(filename, label);
    } else if (entry.isSymbolicLink() && !fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${label}仍含目录链接或无法确认目标类型的链接：${displayManagedPath(filename)}`);
    }
  }
}

/** 基于固定目标与集成提交生成候选，在候选现场完成校验后原样快进目标分支。 */
export async function publishCandidate(repoPath: string, options: CandidateOptions): Promise<{
  candidateSha: string; verification: 'passed' | 'unconfigured'; output: string;
}> {
  const { targetBranch, integrationBranch, targetSha, integrationSha, verifyCommand, signal } = options;
  assertExecutionActive(signal);
  const onLog = options.onLog ?? (() => {});
  const root = path.resolve(options.worktreesRoot ?? WORKTREES_DIR);
  const repository = await repositoryDirectory(repoPath);
  const cwd = path.join(root, repositoryKey(repository), 'candidates', randomUUID());
  await requireCommitSha(repoPath, targetSha);
  await requireCommitSha(repoPath, integrationSha);
  const ref = `refs/heads/${targetBranch}`;
  await gitExec(repoPath, ['check-ref-format', ref]);
  if (await gitExec(repoPath, ['rev-parse', '--verify', ref]) !== targetSha) {
    throw new Error(`目标分支 ${targetBranch} 已偏离预期提交 ${targetSha}`);
  }
  assertExecutionActive(signal);
  await addManagedWorktree(repoPath, root, cwd, ['--detach'], targetSha);
  const created = fs.lstatSync(cwd, { bigint: true });
  let candidateSha = targetSha;
  let output = '';
  let verificationStarted = false;
  let dependenciesDetached = true;
  let dependencyFailure: Error | undefined;
  let failure: { error: unknown } | undefined;
  async function assertCandidate(allowUntracked = false, discardVerificationChanges = false): Promise<void> {
    assertManagedPath(root, cwd);
    const current = fs.lstatSync(cwd, { bigint: true });
    const registered = (await registeredWorktrees(repoPath)).find((entry) => samePath(entry.worktreePath, cwd));
    if (!current.isDirectory() || current.dev !== created.dev || current.ino !== created.ino ||
        !registered?.detached || registered.locked ||
        await repositoryDirectory(cwd) !== repository || !samePath(await gitExec(cwd, ['rev-parse', '--show-toplevel']), cwd) ||
        await gitExec(cwd, ['rev-parse', 'HEAD']) !== candidateSha) {
      throw new Error(`候选工作树归属、登记或提交已变更，现场已保留：${displayManagedPath(cwd)}`);
    }
    await ownerFile(cwd);
    if (discardVerificationChanges) await assertInspectableWorktree(cwd);
    else if (allowUntracked) await assertUnchangedTrackedFiles(cwd);
    else await assertCleanWorktree(cwd);
  }
  try {
    assertExecutionActive(signal);
    await assertCandidate();
    try {
      await gitExec(cwd, ['-c', 'rerere.enabled=false', 'merge', '--no-ff', '-m',
        `合并 ${integrationBranch} 到 ${targetBranch}`, '--', integrationSha]);
    } catch (error) {
      const conflictFiles = await getUnmergedFiles(cwd);
      if (!conflictFiles.length) throw error;
      // 此时仅有本次候选合并的改动，可以中止合并并保留原目标分支。
      await gitExec(cwd, ['merge', '--abort']);
      throw new GitMergeConflictError(integrationBranch, targetBranch, conflictFiles);
    }
    candidateSha = await gitExec(cwd, ['rev-parse', 'HEAD']);
    await gitExec(cwd, ['merge-base', '--is-ancestor', targetSha, candidateSha]);
    await gitExec(cwd, ['merge-base', '--is-ancestor', integrationSha, candidateSha]);
    await assertCandidate();
    assertExecutionActive(signal);
    if (options.onCandidate) {
      await options.onCandidate(cwd, candidateSha);
      assertExecutionActive(signal);
      await assertCandidate();
      assertExecutionActive(signal);
    }
    if (verifyCommand?.trim()) {
      const cleanup: (() => void)[] = [];
      dependenciesDetached = false;
      try {
        await mountCandidateDependencies(repoPath, cwd, cleanup);
        verificationStarted = true;
        const result = await runVerifyProcess(cwd, verifyCommand, onLog, signal);
        output = result.output;
        options.onVerification?.(candidateSha, result);
        if (result.aborted) throw new ExecutionPausedError('验收校验已手动暂停');
        assertExecutionActive(signal);
        if (!result.ok) throw new Error(`候选校验命令失败：${verifyCommand}（${result.exitCode === null ? '进程未正常退出' : '退出码 ' + result.exitCode}）\n${output}`);
      } finally {
        try {
          for (const remove of cleanup.reverse()) remove();
          dependenciesDetached = true;
        } catch (cause) {
          dependencyFailure = new Error(`依赖未能安全拆除：${cause}`, { cause });
        }
      }
    }
  } catch (error) {
    failure = { error };
  }
  // 暂停时可清除校验留在已核实归属的临时候选中的修改。
  try {
    await assertCandidate(verificationStarted, verificationStarted && failure?.error instanceof ExecutionPausedError);
    if (!dependenciesDetached) throw dependencyFailure;
    if (process.platform === 'win32') assertNoWorktreeDirLinks(cwd, '候选');
    const force = verificationStarted ? ['--force'] : [];
    await gitExec(repoPath, ['worktree', 'remove', ...force, '--', cwd]);
  } catch (cleanupError) {
    const original = failure?.error;
    const reason = failure ? `${original instanceof Error ? original.message : String(original)}\n` : '';
    const dependencies = dependencyFailure && cleanupError !== dependencyFailure ? `\n${dependencyFailure.message}` : '';
    throw new Error(`${reason}候选现场已保留：${displayManagedPath(cwd)}（${cleanupError}）${dependencies}`, {
      cause: failure ? original : cleanupError,
    });
  }
  if (failure) throw failure.error;
  // 先安全退场再更新目标，保证发生清理错误时不会同时留下成功发布的结果。
  await fastForwardExpected(repoPath, targetBranch, targetSha, candidateSha, signal);
  return { candidateSha, verification: verifyCommand?.trim() ? 'passed' : 'unconfigured', output };
}
