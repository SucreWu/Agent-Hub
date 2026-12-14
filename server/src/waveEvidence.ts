import { randomUUID } from 'node:crypto';
import { db, nowIso, ProposalStoreError, store, writeTransaction } from './db.js';
import { assertCleanWorktree, gitExec, integrationHead, resolveWorkerOwnedPaths } from './git.js';
import type { ReviewVerdict, SubtaskRecord, TaskGitResources, TaskRecord, WorkerProfile } from './types.js';

export const REVIEW_FORMAT = [
  '这是阻断性只读验收，禁止修改、提交或生成任何文件。请逐项核对实现和验收证据。',
  '严格区分阻断项与非阻断建议：仅将违反任务需求/验收条件、测试或构建失败、明确回归或高危安全缺陷列入 blockers 并给 REJECT。',
  '外部系统协议固有限制（如缺少原子 CAS/ETag）、极端理论竞态、与需求权衡相悖的过度苛求及改进建议不得阻断验收，写入 summary 即可，确认必需项通过后应给出 PASS。',
  '最后单独输出一行 JSON。通过示例：{"verdict":"PASS","summary":"说明实际检查的内容和证据","blockers":[]}。',
  '拒绝示例：{"verdict":"REJECT","summary":"说明拒绝原因","blockers":["阻塞项与责任子任务"]}。',
  '证据不足时 verdict 为 UNKNOWN。只在确认所有必需项通过后给出 PASS。',
].join('\n');

export function checkWorkerRole(item: SubtaskRecord, worker: WorkerProfile): void {
  if (item.kind === 'implement' && (!item.ownedPaths.length || worker.permission !== 'workspace-write')) {
    throw new ProposalStoreError(item.id + ' 需要明确的授权范围和可写工人，请重新分配', 409);
  }
  if (item.kind !== 'implement' && item.ownedPaths.length) {
    throw new ProposalStoreError('只读验收不能包含写入路径', 409);
  }
}

export function addEvidence(task: TaskRecord, item: SubtaskRecord | null, stage: string, data: object): void {
  db.prepare(`INSERT INTO delivery_evidence (task_id, run_id, subtask_id, execution_id, stage, evidence, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(task.id, task.executionRunId, item?.id ?? null, item?.executionId ?? null,
    stage, JSON.stringify(data), nowIso());
}

/** 下游已有开发成果进入集成分支时，从上游检查点另起分支，保留旧分支供核查。 */
export async function reworkBase(task: TaskRecord, item: SubtaskRecord, repoPath: string): Promise<string | null> {
  if (task.status === 'DONE' || item.kind !== 'implement' || !task.integrationBranch || !task.executionRunId) return null;
  const items = store.listSubtasks(task.id);
  const later = items.filter((entry) => entry.wave > item.wave && entry.baseSha);
  if (!later.some((entry) => entry.kind === 'implement' && entry.reviewedSha)) return null;
  const checkpoint = later[0].baseSha!;
  const head = await integrationHead(repoPath, task.integrationBranch);
  if (head === checkpoint) return null;
  await gitExec(repoPath, ['merge-base', '--is-ancestor', checkpoint, head]);
  for (const prior of items.filter((entry) => entry.wave <= item.wave)) {
    if (prior.status !== 'DONE' || !prior.reviewedSha) {
      throw new ProposalStoreError('本波仍有未完成的任务，请核对后再切换集成现场', 409);
    }
    await gitExec(repoPath, ['merge-base', '--is-ancestor', prior.reviewedSha, checkpoint]);
  }
  return checkpoint;
}

export function restartIntegration(task: TaskRecord, base: string): void {
  const runId = randomUUID();
  const changed = db.prepare(`UPDATE tasks SET execution_run_id = ?, integration_branch = NULL,
    conflict_info = NULL, summary_report = '', updated_at = ? WHERE id = ? AND execution_run_id = ?`)
    .run(runId, nowIso(), task.id, task.executionRunId);
  if (!changed.changes) throw new ProposalStoreError('返工期间轮次已切换，请刷新任务', 409);
  // 已确认合入的旧现场可以保留供人工核查，禁止在新轮次中继续写入。
  db.prepare('UPDATE subtasks SET worktree_path = NULL WHERE task_id = ? AND status = ?')
    .run(task.id, 'DONE');
  addEvidence({ ...task, executionRunId: runId }, null, 'restart', {
    base, previousRun: task.executionRunId, previousBranch: task.integrationBranch, version: task.proposalVersion,
  });
}

export function integrationSeed(task: TaskRecord): string | undefined {
  const row = db.prepare('SELECT evidence FROM delivery_evidence WHERE task_id = ? AND run_id = ? AND stage = ? LIMIT 1')
    .get(task.id, task.executionRunId, 'restart');
  return row ? JSON.parse(String(row.evidence)).base : undefined;
}

/** 与监工动作共用事务。旧工作树和提交保留为原始资料，不再充当新波次的输入。 */
export function invalidateLaterWaves(task: TaskRecord, changed: SubtaskRecord): string[] {
  if (changed.kind !== 'implement') return [];
  const invalid = store.listSubtasks(task.id).filter((item) => item.wave > changed.wave &&
    (item.status !== 'PENDING' || item.baseSha || item.worktreePath || item.sessionId));
  if (!invalid.length) return [];
  const ids = invalid.map((item) => item.id);
  const sites = Object.fromEntries(ids.map((id) => [id, randomUUID()]));
  addEvidence(task, changed, 'invalidated', { reason: '上游返工', sites: invalid.map((item) => ({
    id: item.id, executionId: item.executionId, baseSha: item.baseSha, reviewedSha: item.reviewedSha,
    checkedTree: item.checkedTree, branch: item.branchName, worktree: item.worktreePath,
    status: item.status, verdict: item.verdict, summary: item.reviewSummary,
  })) });
  db.prepare(`UPDATE subtasks SET execution_id = site.value, status = ?, retry_count = 0, reviewed_sha = NULL,
    base_sha = NULL, branch_name = NULL, worktree_path = NULL, session_id = NULL, last_output = '', diff_text = '',
    verdict = NULL, checked_tree = NULL, review_summary = NULL, error_message = NULL, updated_at = ?
    FROM json_each(?) AS site WHERE subtasks.id = site.key AND subtasks.task_id = ?`)
    .run('PENDING', nowIso(), JSON.stringify(sites), task.id);
  db.prepare('DELETE FROM supervisor_cli_sessions WHERE subtask_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
  if (task.conflictInfo && invalid.some((item) => item.branchName === task.conflictInfo?.sourceBranch)) {
    store.updateTask(task.id, { conflictInfo: null, summaryReport: '' });
  }
  return ids;
}

export function readVerdict(output: string): { verdict: ReviewVerdict; summary: string } {
  const missing = { verdict: 'UNKNOWN' as const, summary: '未收到有效的结构化审查结论，请补充审查证据' };
  const text = output.trim();
  const block = text.match(/(?:^|\n)`{3}json\s*\n([\s\S]*?)\n`{3}$/);
  try {
    const result = JSON.parse(block?.[1] ?? text.split(/\r?\n/).at(-1)!);
    if (!result || typeof result.summary !== 'string' || !result.summary.trim() ||
        !Array.isArray(result.blockers) || result.blockers.some((b: unknown) => typeof b !== 'string' || !b.trim())) return missing;
    const verdict = result.verdict === 'REJECT' || result.blockers.length ? 'REJECT' :
      result.verdict === 'PASS' ? 'PASS' : 'UNKNOWN';
    return { verdict, summary: [result.summary, ...result.blockers].join('。').slice(0, 4000) };
  } catch {
    return missing;
  }
}

export async function confirmReadOnly(cwd: string, expectedSha: string): Promise<string> {
  await assertCleanWorktree(cwd, true);
  const head = await gitExec(cwd, ['rev-parse', 'HEAD']);
  if (head !== expectedSha) throw new Error('只读工人更改了提交，已阻止合入并保留现场');
  return gitExec(cwd, ['rev-parse', expectedSha + '^{tree}']);
}

export function saveVerdict(task: TaskRecord, item: SubtaskRecord, sha: string, tree: string,
  output: string, phase: 'wave' | 'candidate'): void {
  const { verdict, summary } = readVerdict(output);
  writeTransaction(db, () => {
    const current = store.getTask(task.id);
    if (current?.executionRunId !== task.executionRunId ||
        current?.status !== (phase === 'wave' ? 'RUNNING' : 'VERIFYING')) {
      throw new ProposalStoreError('审查返回时任务状态或轮次发生变化', 409);
    }
    const update = db.prepare(`UPDATE subtasks SET checked_tree = ?, verdict = ?, review_summary = ?,
      last_output = ?, updated_at = ? WHERE id = ? AND execution_id = ?`)
      .run(tree, verdict, summary, output, nowIso(), item.id, item.executionId);
    if (!update.changes) throw new ProposalStoreError('审查执行已失效', 409);
    addEvidence(task, item, phase, { sha, tree, verdict, summary });
  });
  if (verdict !== 'PASS') throw new Error(item.id + ' 审查未通过（' + verdict + '）：' + summary);
}

export async function checkImplementation(item: SubtaskRecord, cwd: string, sha: string, files: string[]): Promise<void> {
  if (!files.length) throw new Error('开发任务没有实际文件变更，请核查交付内容或重新审批为只读节点');
  const paths = await resolveWorkerOwnedPaths(cwd, sha, item.requiredPaths);
  const changed = new Set(files);
  const missing = paths.filter((path) => !changed.has(path.replaceAll('\\', '/')));
  if (missing.length) throw new Error('缺少要求变更的文件：' + missing.join('、'));
}

/** 只公开本轮最近一次实际运行的命令，不向页面下发完整审批资料和工作树路径。 */
export function latestVerification(task: TaskRecord) {
  if (!task.executionRunId) return null;
  const row = db.prepare(`SELECT evidence, created_at FROM delivery_evidence
    WHERE task_id = ? AND run_id = ? AND stage = ? ORDER BY id DESC LIMIT 1`)
    .get(task.id, task.executionRunId, 'command');
  if (!row) return null;
  const { candidateSha, tree, result, exitCode, verifyCommand, summary } = JSON.parse(String(row.evidence));
  return { candidateSha, tree, result, exitCode, verifyCommand, summary, createdAt: row.created_at };
}

export function deliveryLines(plan: TaskGitResources, tree: string): string[] {
  const items = store.listSubtasks(plan.task.id);
  return items.map((item) => {
    const label = '- [x] **' + item.id + ' ' + item.title + '**（工人：`' + item.workerId + '`';
    if (item.kind === 'implement') return label + '，审查提交：`' + item.reviewedSha + '`）';
    if (item.verdict !== 'PASS' || item.checkedTree !== tree) throw new Error('缺少针对当前候选的通过证据：' + item.id);
    return label + '，只读验收：PASS，文件树：`' + item.checkedTree + '`）' + item.reviewSummary;
  });
}
