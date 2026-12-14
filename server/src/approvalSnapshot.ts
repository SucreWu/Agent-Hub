import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { ProposalStoreError, store } from './db.js';
import { gitExec, isGitRepository } from './git.js';
import { inputSnapshot } from './inputPolicy.js';
import type { ApprovalSnapshot, RepoRecord, TaskRecord, TaskAttachment } from './types.js';

/** 文件逐个流式读取，避免在数据库写事务内访问磁盘。 */
async function contentDigest(files: TaskAttachment[]): Promise<string | null> {
  if (!files.length) return null;
  const digest = createHash('sha256');
  for (const file of files) {
    const content = createHash('sha256');
    try {
      for await (const chunk of createReadStream(file.filePath)) content.update(chunk);
    } catch {
      throw new ProposalStoreError('无法读取需求附件“' + file.filename + '”，请核对文件后再继续', 409);
    }
    digest.update(content.digest());
  }
  return digest.digest('hex');
}

export async function readApprovalSnapshot(task: TaskRecord, repo: RepoRecord, targetSha?: string | null): Promise<ApprovalSnapshot> {
  const files = store.listAttachments(task.id);
  const snapshot = inputSnapshot(task, repo, files);
  if (targetSha === undefined && await isGitRepository(repo.path)) {
    targetSha = await gitExec(repo.path, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + snapshot.targetBranch + '^{commit}']);
  }
  return { ...snapshot, targetSha: targetSha ?? null, contentDigest: await contentDigest(files) };
}

export function validateApprovalInput(task: TaskRecord): void {
  const repo = store.getRepo(task.repoId);
  if (!repo || !task.approvalSnapshot) {
    throw new ProposalStoreError('缺少可核实的方案快照，请重新发布并审批', 409);
  }
  const current = inputSnapshot(task, repo, store.listAttachments(task.id));
  const original = task.approvalSnapshot;
  if (original.inputDigest !== current.inputDigest || original.verifyCommand !== current.verifyCommand) {
    throw new ProposalStoreError('需求、附件、目标或验收命令已发生变化，请重新发布方案', 409);
  }
}

export async function validateSnapshotFiles(task: TaskRecord): Promise<void> {
  const snapshot = task.approvalSnapshot;
  const repo = store.getRepo(task.repoId);
  if (!snapshot || !repo) throw new ProposalStoreError('无法确认原审批输入，请重新发布完整方案', 409);
  const files = store.listAttachments(task.id);
  if (inputSnapshot(task, repo, files).inputDigest !== snapshot.inputDigest ||
      (files.length && (!snapshot.contentDigest || await contentDigest(files) !== snapshot.contentDigest))) {
    throw new ProposalStoreError('需求附件已变化，当前轮次不可继续，请核对后重新发布方案', 409);
  }
}

export async function validateTargetSha(task: TaskRecord, repo: RepoRecord): Promise<void> {
  const snapshot = task.approvalSnapshot;
  if (snapshot?.targetSha) {
    const current = await gitExec(repo.path, ['rev-parse', '--verify', '--end-of-options',
      'refs/heads/' + snapshot.targetBranch + '^{commit}']).catch(() => null);
    if (current !== snapshot.targetSha) throw new ProposalStoreError('目标提交已变化，请基于最新提交重新发布方案', 409);
  }
  await validateSnapshotFiles(task);
}

/** 执行只使用批准时的验收命令，后续仓库配置对下一版生效。 */
export function getApprovedVerify(task: TaskRecord, repo: RepoRecord): string {
  if (!task.approvalSnapshot || repo.id !== task.repoId) throw new ProposalStoreError('缺少本轮验收策略', 409);
  return task.approvalSnapshot.verifyCommand;
}
