import { db, ProposalStoreError, store, writeTransaction } from './db.js';
import { gitExec } from './git.js';
import type { RepoRecord, TaskRecord } from './types.js';

// 只保留尚未确认的最终发布。任务状态和意图删除必须在同一 SQLite 事务内完成。
db.exec(`
  CREATE TABLE IF NOT EXISTS pending_deliveries (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    repo_path TEXT NOT NULL,
    target_branch TEXT NOT NULL,
    target_sha TEXT NOT NULL,
    candidate_sha TEXT NOT NULL,
    report TEXT NOT NULL
  )
`);

export function assertDeliverySettled(task: TaskRecord): void {
  if (hasPendingDelivery(task)) {
    throw new ProposalStoreError('上次发布结果尚未核对，请恢复仓库连接后先继续执行以完成对账', 409);
  }
}

interface Delivery {
  task_id: string;
  run_id: string;
  version: number;
  repo_path: string;
  target_branch: string;
  target_sha: string;
  candidate_sha: string;
  report: string;
}

export function hasPendingDelivery(task: TaskRecord): boolean {
  return Boolean(db.prepare('SELECT 1 FROM pending_deliveries WHERE task_id = ?').get(task.id));
}

/** 清单复核后同步占用发布阶段。此后暂停必须失败，直至 Git 结果确定。 */
export function beginDelivery(
  task: TaskRecord, repo: RepoRecord, branch: string, target: string, candidate: string, report: string,
): void {
  const current = store.getTask(task.id);
  if (!task.executionRunId || current?.status !== 'VERIFYING' || current.executionRunId !== task.executionRunId ||
      current.approvedProposalVersion !== task.proposalVersion || current.repoId !== repo.id) {
    throw new ProposalStoreError('发布前任务状态或轮次已变化', 409);
  }
  db.prepare(`INSERT INTO pending_deliveries
    (task_id, run_id, version, repo_path, target_branch, target_sha, candidate_sha, report)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(task.id, task.executionRunId, task.proposalVersion, repo.path,
    branch, target, candidate, report);
}

/** 发布成功、确认未发布、旧轮次失效均须按原轮次删除意图，避免跨轮修改。 */
function settle(row: Delivery, published: boolean): void {
  writeTransaction(db, () => {
    const removed = db.prepare('DELETE FROM pending_deliveries WHERE task_id = ? AND run_id = ? AND candidate_sha = ?')
      .run(row.task_id, row.run_id, row.candidate_sha);
    if (removed.changes !== 1) throw new ProposalStoreError('发布记录已变更', 409);
    if (published) {
      const current = store.getTask(row.task_id);
      if (!current || current.executionRunId !== row.run_id || current.proposalVersion !== row.version ||
          current.approvedProposalVersion !== row.version) throw new ProposalStoreError('发布完成时轮次已变更', 409);
      store.updateTask(row.task_id, { status: 'DONE', mergeCommit: row.candidate_sha, summaryReport: row.report });
    }
  });
}

/** 仅从 Git 读取发布结果，不自动重试写入；目标已继续快进时仍能确认原候选。 */
export async function reconcileDelivery(taskId: string): Promise<'published' | 'unchanged' | 'changed' | 'none'> {
  const row = db.prepare('SELECT * FROM pending_deliveries WHERE task_id = ?').get(taskId) as unknown as Delivery | undefined;
  if (!row) return 'none';
  const task = store.getTask(taskId);
  if (!task || task.executionRunId !== row.run_id || task.proposalVersion !== row.version) {
    settle(row, false);
    return 'none';
  }
  const repo = store.getRepo(task.repoId);
  if (!repo || repo.path !== row.repo_path) throw new Error('发布现场与受管仓库不一致，无法核对目标提交');
  const head = await gitExec(repo.path, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${row.target_branch}^{commit}`]);
  let published = head === row.candidate_sha;
  if (!published && head !== row.target_sha) {
    try {
      await gitExec(repo.path, ['merge-base', '--is-ancestor', row.candidate_sha, head]);
      published = true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 1)) throw error;
    }
  }
  settle(row, published);
  if (published) return 'published';
  return head === row.target_sha ? 'unchanged' : 'changed';
}

/** 在普通中断恢复之前补账。单个仓库离线时保留意图，待该任务恢复时再次检查。 */
export async function recoverDeliveries(): Promise<void> {
  for (const { task_id } of db.prepare('SELECT task_id FROM pending_deliveries').all()) {
    const taskId = String(task_id);
    try {
      if (await reconcileDelivery(taskId) === 'published') {
        store.appendLog(taskId, 'info', '已从本地目标分支确认上次发布，补记任务完成');
      }
    } catch (error) {
      store.appendLog(taskId, 'warn', `发布结果待核对，已保留发布记录：${error}`);
    }
  }
}
