import { createHash } from 'node:crypto';
import type { ApprovalSnapshot, RepoRecord, TaskAttachment, TaskRecord, ProposalSubtaskInput } from './types.js';

/** 只记录输入摘要，快照不保存附件路径和工人环境变量。 */
export function inputSnapshot(task: TaskRecord, repo: RepoRecord, files: TaskAttachment[]): ApprovalSnapshot {
  const targetBranch = task.targetBranch || repo.defaultBranch || 'main';
  const inputs = [task.repoId, targetBranch, task.title, task.requirement,
    files.map(({ id, filename, mimeType, size }) => [id, filename, mimeType, size])];
  return {
    targetBranch, targetSha: null, verifyCommand: repo.verifyCommand, attachmentCount: files.length,
    inputDigest: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),
    contentDigest: null, overlaps: [],
  };
}

export function kindOf(item: ProposalSubtaskInput) {
  return item.kind ?? (item.ownedPaths?.length ? 'implement' : 'review');
}

/** 路径交集仅提示冲突风险，审批者可允许两个任务操作同一目录的不同文件。 */
export function overlappingScopes(items: readonly ProposalSubtaskInput[]): string[] {
  const waves = new Map<number, Map<string, number>>();
  const warnings = new Set<string>();
  items.forEach((item, index) => {
    const wave = item.wave ?? 1;
    const paths = waves.get(wave) ?? new Map<string, number>();
    for (const entry of item.ownedPaths ?? []) {
      const key = entry.replaceAll('\\', '/').replace(/\/\*{0,2}$/, '').toLowerCase();
      for (const [seen, prior] of paths) {
        if (prior !== index && (key === seen || key.startsWith(seen + '/') || seen.startsWith(key + '/'))) {
          warnings.add('第 ' + wave + ' 波的 S' + (prior + 1) + ' 和 S' + (index + 1) + ' 授权范围重叠：' + entry);
        }
      }
      paths.set(key, index);
    }
    waves.set(wave, paths);
  });
  return [...warnings];
}
