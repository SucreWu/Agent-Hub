import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { db, nowIso, ProposalStoreError, store, writeTransaction } from './db.js';
import type { ActionBinding, ActionReceipt, SubtaskRecord, SupervisorAction, TaskMessage, TaskRecord } from './types.js';

// 每张卡片只有一个动作编号。直接派工没有来源消息，沿用客户端生成的请求编号。
db.exec(`
  CREATE TABLE IF NOT EXISTS supervisor_actions (
    action_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    message_id INTEGER UNIQUE REFERENCES task_messages(id) ON DELETE CASCADE,
    subtask_id TEXT,
    proposal_version INTEGER NOT NULL,
    execution_run_id TEXT,
    binding_json TEXT NOT NULL,
    action_json TEXT NOT NULL,
    status TEXT NOT NULL,
    detail TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_supervisor_actions_scope
    ON supervisor_actions(task_id, proposal_version, execution_run_id, status);
  CREATE TABLE IF NOT EXISTS supervisor_action_waits (
    action_id TEXT PRIMARY KEY REFERENCES supervisor_actions(action_id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    site_digest TEXT NOT NULL,
    git_digest TEXT NOT NULL
  );
`);

type Row = Record<string, unknown>;
type Scope = Pick<TaskRecord, 'proposalVersion' | 'executionRunId' | 'updatedAt'> & {
  sites: Map<string, Pick<SubtaskRecord, 'executionId' | 'updatedAt'>>;
};

export function captureActionScope(taskId: string): Scope | undefined {
  const task = db.prepare('SELECT proposal_version, execution_run_id, updated_at FROM tasks WHERE id = ?').get(taskId);
  if (!task) return;
  // 生成凭据只需现场标识，避免把所有历史输出和文件差异再次装入内存。
  const sites = db.prepare('SELECT id, execution_id, updated_at FROM subtasks WHERE task_id = ?').all(taskId);
  return {
    proposalVersion: Number(task.proposal_version), executionRunId: task.execution_run_id as string | null,
    updatedAt: String(task.updated_at),
    sites: new Map(sites.map((s) => [String(s.id), { executionId: s.execution_id as string | null, updatedAt: String(s.updated_at) }])),
  };
}

function makeBinding(scope: Scope, action: SupervisorAction, actionId: string): ActionBinding {
  const site = action.type === 'update_proposal' ? undefined : scope.sites.get(action.subtaskId);
  return {
    actionId, proposalVersion: scope.proposalVersion, executionRunId: scope.executionRunId,
    executionId: site?.executionId ?? null, revision: site?.updatedAt ?? scope.updatedAt,
  };
}

function receipt(row: Row): ActionReceipt {
  return {
    actionId: String(row.action_id), subtaskId: row.subtask_id as string | null,
    status: row.status as ActionReceipt['status'], detail: String(row.detail),
  };
}

function saveAction(taskId: string, binding: ActionBinding, action: SupervisorAction, messageId: number | null) {
  const status = messageId === null ? 'queued' : 'offered';
  db.prepare(`INSERT INTO supervisor_actions
    (action_id, task_id, message_id, subtask_id, proposal_version, execution_run_id, binding_json, action_json, status, detail, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    binding.actionId, taskId, messageId, action.type === 'update_proposal' ? null : action.subtaskId,
    binding.proposalVersion, binding.executionRunId, JSON.stringify(binding), JSON.stringify(action), status,
    messageId === null ? '等待分配工人' : '等待确认', nowIso(),
  );
}

/** 仅在本次生成结束时登记，读取历史消息时严禁用当前现场补签。 */
export function offerAction(message: TaskMessage, scope: Scope, action: SupervisorAction): void {
  saveAction(message.taskId, makeBinding(scope, action, 'card-' + randomUUID()), action, message.id);
}

function card(row: Row) {
  return { binding: JSON.parse(String(row.binding_json)) as ActionBinding, receipt: receipt(row) };
}

export function actionCards(taskId: string) {
  const rows = db.prepare(`SELECT message_id, action_id, subtask_id, binding_json, status, detail
    FROM supervisor_actions WHERE task_id = ? AND message_id IS NOT NULL`).all(taskId);
  return new Map(rows.map((row) => [Number(row.message_id), card(row)]));
}

export function actionCard(message: TaskMessage) {
  const row = db.prepare('SELECT * FROM supervisor_actions WHERE task_id = ? AND message_id = ?').get(message.taskId, message.id);
  return row && card(row);
}

export function activeActionReceipts(task: TaskRecord) {
  return db.prepare(`SELECT a.action_id, a.subtask_id, a.status, a.detail, w.token, w.worker_id,
      json_extract(a.action_json, '$.type') AS kind, json_extract(a.action_json, '$.instruction') AS instruction
    FROM supervisor_actions a LEFT JOIN supervisor_action_waits w ON w.action_id = a.action_id
    WHERE a.task_id = ? AND a.proposal_version = ? AND a.execution_run_id IS ? AND a.status <> ?
    ORDER BY a.updated_at DESC`).all(task.id, task.proposalVersion, task.executionRunId, 'offered').map((row) => ({
      ...receipt(row),
      ...(row.status === 'interrupted' && row.token ? { recovery: {
        token: String(row.token), workerId: String(row.worker_id), kind: String(row.kind), instruction: String(row.instruction ?? ''),
      } } : {}),
    }));
}

export function assertActionsSettled(task: TaskRecord): void {
  const blocked = activeActionReceipts(task).filter((item) => item.status === 'interrupted' && item.subtaskId);
  if (blocked.length) {
    throw new ProposalStoreError(`监工指令中断，请重新确认返工或转派后再继续：${blocked.map((r) => r.subtaskId).join('、')}`, 409);
  }
}

function conflict(message: string): never {
  throw new ProposalStoreError(message, 409);
}

/** 先返回同一请求的已有回执，再检查新动作的现场。允许用户首次确认时选择是否续用会话。 */
export function inspectAction(task: TaskRecord, action: SupervisorAction, input: unknown, manualFallback: boolean, resuming = false) {
  const raw = (input as { binding?: ActionBinding }).binding;
  if (!raw && ['proposalVersion', 'executionRunId', 'executionId', 'actionId'].some((field) => Object.hasOwn(input as object, field))) {
    conflict('请使用完整的监工指令凭据，不能单独指定版本或执行编号');
  }
  const actionId = raw?.actionId ?? (manualFallback && raw === undefined ? 'internal-' + randomUUID() : '');
  if (typeof actionId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(actionId)) {
    conflict('缺少有效的监工指令凭据，请刷新任务或重新生成指令');
  }
  const row = db.prepare('SELECT * FROM supervisor_actions WHERE action_id = ?').get(actionId);
  if (row) {
    const original = JSON.parse(String(row.action_json)) as SupervisorAction;
    if (row.status === 'offered' && original.type === 'rework_subtask' && action.type === 'rework_subtask') {
      original.sessionMode = action.sessionMode;
    }
    if (row.task_id !== task.id || !isDeepStrictEqual(raw, card(row).binding) ||
        !isDeepStrictEqual(JSON.parse(JSON.stringify(original)), JSON.parse(JSON.stringify(action)))) {
      conflict('指令编号已绑定其他内容或执行现场，请重新确认');
    }
    if (row.status === 'applied' || row.status === 'queued') return { previous: receipt(row) };
    if (row.status !== (resuming ? 'interrupted' : 'offered')) conflict(String(row.detail));
  } else if (!manualFallback && (action.type === 'update_proposal' || !actionId.startsWith('manual-'))) {
    conflict('找不到监工指令的来源记录，请重新生成指令');
  }
  const scope = captureActionScope(task.id);
  if (!scope) conflict('任务已删除，不能下发监工动作');
  const binding = makeBinding(scope, action, actionId);
  if ((!manualFallback || raw !== undefined) && !isDeepStrictEqual(raw, binding)) {
    conflict('指令所见的方案、执行轮次或子任务已变更，请刷新后重新确认');
  }
  return { binding, fromCard: Boolean(row) };
}

export function queueAction(taskId: string, action: SupervisorAction, binding: ActionBinding, fromCard: boolean, resuming = false) {
  if (fromCard) {
    const updated = db.prepare(`UPDATE supervisor_actions SET action_json = ?, status = ?, detail = ?, updated_at = ?
      WHERE action_id = ? AND status = ?`).run(JSON.stringify(action), 'queued', '等待下发', nowIso(), binding.actionId,
        resuming ? 'interrupted' : 'offered');
    if (updated.changes !== 1) conflict('监工动作已被其他请求受理');
  } else {
    saveAction(taskId, binding, action, null);
  }
}

export function finishAction(actionId: string, status: 'applied' | 'failed' | 'interrupted', detail: string): ActionReceipt {
  const row = db.prepare(`UPDATE supervisor_actions SET status = ?, detail = ?, updated_at = ?
    WHERE action_id = ? AND status = ? RETURNING *`).get(status, detail, nowIso(), actionId, 'queued');
  if (!row) conflict('监工动作已结束或中断，请刷新任务');
  if (status === 'applied' && row.subtask_id) {
    db.prepare(`UPDATE supervisor_actions SET status = ?, detail = ?, updated_at = ?
      WHERE task_id = ? AND proposal_version = ? AND execution_run_id IS ? AND subtask_id = ? AND status = ?`)
      .run('superseded', '原指令中断，已由新指令接替', nowIso(), String(row.task_id), Number(row.proposal_version),
        row.execution_run_id, row.subtask_id, 'interrupted');
  }
  return receipt(row);
}

/** 仅对确实还在等待名额的指令保留恢复凭据，不落盘工人环境变量和命令参数。 */
export function waitSiteDigest(task: TaskRecord, site: SubtaskRecord, workerId: string, action: SupervisorAction) {
  const worker = store.getWorker(workerId);
  const repo = store.getRepo(task.repoId);
  if (!worker || !repo || !task.executionRunId || !site.executionId) conflict('无法核实原排队现场');
  return createHash('sha256').update(JSON.stringify([
    task.id, task.proposalVersion, task.approvedProposalVersion, task.executionRunId, task.approvalSnapshot,
    task.integrationBranch, task.mergeCommit, task.conflictInfo, repo.path, site, worker, action,
  ])).digest('hex');
}

export function saveActionWait(actionId: string, workerId: string, digest: string, gitDigest: string) {
  db.prepare(`INSERT INTO supervisor_action_waits(action_id, token, worker_id, site_digest, git_digest)
    VALUES (?, ?, ?, ?, ?)`).run(actionId, randomUUID(), workerId, digest, gitDigest);
}

export function removeActionWait(actionId: string): void {
  db.prepare('DELETE FROM supervisor_action_waits WHERE action_id = ?').run(actionId);
}

export function cancelTaskWaits(taskId: string): void {
  db.prepare(`DELETE FROM supervisor_action_waits WHERE action_id IN
    (SELECT action_id FROM supervisor_actions WHERE task_id = ? AND status = ?)`).run(taskId, 'queued');
}

export function readActionWait(taskId: string, actionId: string, token: string) {
  const row = db.prepare(`SELECT a.*, w.token, w.worker_id, w.site_digest, w.git_digest
    FROM supervisor_actions a LEFT JOIN supervisor_action_waits w ON w.action_id = a.action_id
    WHERE a.task_id = ? AND a.action_id = ?`).get(taskId, actionId);
  if (!row) conflict('找不到原监工指令');
  if (row.status === 'queued' || row.status === 'applied') return { previous: receipt(row) };
  if (row.status !== 'interrupted' || !token || row.token !== token) conflict('原排队凭据已失效，请重新下发');
  const action = JSON.parse(String(row.action_json)) as SupervisorAction;
  if (action.type === 'update_proposal' || action.subtaskId !== row.subtask_id) conflict('原指令没有可恢复的派工内容');
  const task = store.getTask(taskId);
  const site = store.getSubtask(action.subtaskId);
  const workerId = String(row.worker_id);
  if (!task || !site || !site.executionId || !task.executionRunId ||
      workerId !== (action.type === 'reassign_subtask' ? action.targetWorkerId : site.workerId) ||
      row.site_digest !== waitSiteDigest(task, site, workerId, action)) {
    const reason = '原工人或子任务现场已变化，请重新下发';
    writeTransaction(db, () => {
      removeActionWait(actionId);
      db.prepare('UPDATE supervisor_actions SET detail = ?, updated_at = ? WHERE action_id = ? AND status = ?')
        .run(reason, nowIso(), actionId, 'interrupted');
    });
    conflict(reason);
  }
  return {
    action, binding: card(row).binding, workerId,
    siteDigest: String(row.site_digest), gitDigest: String(row.git_digest),
  };
}

/** 启动时只标记中断，即便有等待凭据也必须经用户确认才能继续。 */
export function recoverSupervisorActions(): void {
  const reason = '服务重启时监工指令尚未确认执行，请核对现场后重新下发';
  const rows = db.prepare(`UPDATE supervisor_actions SET status = ?,
    detail = CASE WHEN action_id IN (SELECT action_id FROM supervisor_action_waits) THEN ? ELSE ? END,
    updated_at = ? WHERE status = ? RETURNING task_id, subtask_id, detail`)
    .all('interrupted', '等待工人名额时服务重启，确认后将重新核对原始现场', reason, nowIso(), 'queued');
  for (const row of rows) {
    store.appendLog(String(row.task_id), 'warn', String(row.detail), row.subtask_id as string | null);
  }
}
