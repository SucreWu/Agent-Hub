import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { actionCards, activeActionReceipts } from '../supervisorActions.js';
import { DATA_DIR, ProposalStoreError, RepoStoreError, store } from '../db.js';
import { assertDeliverySettled, hasPendingDelivery } from '../deliveryJournal.js';
import { latestVerification } from '../waveEvidence.js';
import { validateApprovalInput, validateTargetSha } from '../approvalSnapshot.js';
import { ensureLocalBranch, isGitRepository, listLocalBranches } from '../git.js';
import {
  ChatRequestError, ConflictRequestError, assertSupervisorChatIdle, chatWithSupervisor, cleanupPreviousExecution,
  deleteSupervisorChatSession, deliverSupervisorChat, dispatchSupervisorAction, hasActiveExecution, hasActivePlannerRun,
  hasActiveTaskRun, isTaskPausing, listSupervisorChatSessions, pauseAllRunningTasks, pauseRunningTask,
  publishTaskProposal, resolveConflictWithCli, resumeAllPausedTasks, resumeApprovedTask,
  runApprovedTask, runCliPlanner, startCliPlanner, supervisorChatSnapshot, withSupervisorAction, resumeSupervisorAction,
} from '../orchestrator.js';
import { isObject, SiyuanError } from '../siyuan.js';
import { publicChatMessage, type DeliveryChatInput } from '../supervisorChat.js';
import type { ProposalSubtaskInput, RepoRecord, TaskChatInput, TaskRecord } from '../types.js';
import { validateRepoBranch } from './repos.js';
import { assertLocalSameOrigin, CreateInputError, emitTaskUpdated, publicSubtask, readCreateBody, readNonBlank } from './shared.js';
import { checkSiyuanTaskBusy, readNotebookId, resolveNewTaskGroup } from './siyuan.js';

async function resolveNewTaskBranch(
  repo: RepoRecord, branch: string, createBranchIfMissing?: boolean,
): Promise<string> {
  const target = await validateRepoBranch(branch);
  try {
    if (await isGitRepository(repo.path)) {
      const { branches } = await listLocalBranches(repo.path);
      if (!branches.includes(target)) {
        if (createBranchIfMissing === false) throw new Error(`目标分支 ${target} 不存在`);
        await ensureLocalBranch(repo.path, target, repo.defaultBranch);
      }
    } else if (createBranchIfMissing === true && fs.existsSync(repo.path)) {
      throw new Error(`路径不在有效的 Git 仓库工作区内：${repo.path}`);
    }
    return target;
  } catch (error) {
    throw new RepoStoreError(error instanceof Error ? error.message : String(error), 400);
  }
}

function resolveAutoPlannerWorker(architectDriver: string): string | null {
  if (architectDriver === 'manual') return null;
  return architectDriver === 'antigravity' ? 'agy-coder' : architectDriver;
}

function readChatInput(body: unknown): TaskChatInput | DeliveryChatInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ChatRequestError(400, '对话请求必须是 JSON 对象');
  }
  const { delivery, requestId, message, attachmentIds, workerId, subtaskId, expectedTurnId, mode, resetSession } =
    body as Record<string, unknown>;
  const isId = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
  if ((message !== undefined && typeof message !== 'string') ||
      (workerId !== undefined && !isId(workerId)) ||
      (subtaskId !== undefined && subtaskId !== null && !isId(subtaskId)) ||
      (mode !== undefined && mode !== 'diagnose' && mode !== 'subtask_resume') ||
      (resetSession !== undefined && typeof resetSession !== 'boolean')) {
    throw new ChatRequestError(400, '对话内容或目标字段无效');
  }
  const text = message?.trim() ?? '';
  const worker = workerId?.trim();
  if (delivery === undefined) {
    if (!text) throw new ChatRequestError(400, '请输入对话内容');
    return { message: text, workerId: worker, subtaskId: subtaskId?.trim(), mode, resetSession };
  }
  if ((delivery !== 'queue' && delivery !== 'steer') || !isId(requestId) || mode === 'subtask_resume' || resetSession) {
    throw new ChatRequestError(400, '请指定有效的普通咨询投递方式和请求编号');
  }
  if (attachmentIds !== undefined && (!Array.isArray(attachmentIds) || !attachmentIds.every(isId))) {
    throw new ChatRequestError(400, '附件编号必须为非空字符串数组');
  }
  if (!text && !attachmentIds?.length) throw new ChatRequestError(400, '请输入文字或上传附件');
  if (delivery === 'steer' && !isId(expectedTurnId)) {
    throw new ChatRequestError(400, '同轮追加必须指定目标轮次编号');
  }
  return {
    delivery, requestId: requestId.trim(), message: text, workerId: worker,
    subtaskId: subtaskId === null ? null : subtaskId?.trim(),
    attachmentIds: attachmentIds?.map((id) => id.trim()),
    expectedTurnId: typeof expectedTurnId === 'string' ? expectedTurnId.trim() : undefined,
  };
}

function requestedProposalVersion(body: unknown): number {
  const version = isObject(body) ? body.proposalVersion : undefined;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new ProposalStoreError('请携带有效的方案版本，刷新后重试', 409);
  }
  return version;
}

function readBatchRepoId(body: unknown): string | undefined {
  const repoId = isObject(body) ? body.repoId : undefined;
  if (repoId !== undefined && typeof repoId !== 'string') throw new CreateInputError('repoId 必须是字符串');
  return repoId;
}

export function registerTaskBaseRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: { repoId?: string; q?: string } }>('/api/tasks', {
    schema: {
      querystring: {
        type: 'object',
        properties: { repoId: { type: 'string' }, q: { type: 'string' } },
      },
    },
  }, async (req) => store.listTasks(req.query.repoId, req.query.q));

  app.post('/api/tasks', async (req, reply) => {
    const body = readCreateBody(req.body);
    const repoId = readNonBlank(body.repoId, 'repoId');
    const repo = store.getRepo(repoId);
    if (!repo) throw new CreateInputError('repoId 指定的仓库不存在');
    const title = readNonBlank(body.title, 'title');
    const {
      requirement, architectDriver = 'antigravity', deferPlanning = false, siyuanNotebookId, targetBranch, createBranchIfMissing,
    } = body;
    if (typeof requirement !== 'string') throw new CreateInputError('requirement 必须是字符串，可以为空');
    if (typeof deferPlanning !== 'boolean') throw new CreateInputError('deferPlanning 必须是布尔值');
    if (typeof architectDriver !== 'string' || !architectDriver.trim() ||
        (architectDriver !== 'antigravity' && architectDriver !== 'manual' && !store.getWorker(architectDriver))) {
      throw new CreateInputError('architectDriver 必须是 antigravity、manual 或已注册工人 ID');
    }
    if (targetBranch !== undefined && typeof targetBranch !== 'string') {
      return reply.code(400).send({ error: '目标分支必须为字符串' });
    }
    if (createBranchIfMissing !== undefined && typeof createBranchIfMissing !== 'boolean') {
      return reply.code(400).send({ error: '是否自动创建目标分支必须为布尔值' });
    }
    if (siyuanNotebookId != null) {
      assertLocalSameOrigin(req, reply, '仅允许从本机同源创建带思源分组的任务');
      if (reply.sent) return reply;
    }
    const rawBranch = targetBranch?.trim() ?? '';
    let task: TaskRecord;
    try {
      const notebookId = siyuanNotebookId == null ? undefined : readNotebookId(siyuanNotebookId)!;
      let group = notebookId === undefined ? undefined : resolveNewTaskGroup(notebookId);
      let resolvedBranch = repo.defaultBranch || 'main';
      if (rawBranch) {
        resolvedBranch = await resolveNewTaskBranch(repo, rawBranch, createBranchIfMissing);
        if (notebookId !== undefined) group = resolveNewTaskGroup(notebookId);
      }
      task = store.createTask({ repoId, title, requirement, architectDriver, targetBranch: resolvedBranch }, group);
    } catch (error) {
      if (!(error instanceof SiyuanError)) throw error;
      const message = error.statusCode === 400 ? `siyuanNotebookId ${error.message}` : error.message;
      return reply.code(error.statusCode).send({ ok: false, error: message });
    }
    emitTaskUpdated(task.id);
    const plannerWorkerId = resolveAutoPlannerWorker(task.architectDriver);
    if (!deferPlanning && plannerWorkerId && store.getWorker(plannerWorkerId)?.status === 'AVAILABLE') {
      void runCliPlanner(task.id, plannerWorkerId);
      return store.getTask(task.id) ?? task;
    }
    return task;
  });

  app.get('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = store.getTask(id);
    if (!task) {
      return reply.code(404).send({ error: 'Task not found' });
    }
    return {
      task,
      subtasks: store.listSubtasks(id).map(publicSubtask),
      logs: store.listLogs(id, 400),
      plannerRunning: hasActivePlannerRun(id),
      deliveryPending: hasPendingDelivery(task),
      verification: latestVerification(task),
      actionReceipts: activeActionReceipts(task),
      pausing: isTaskPausing(id),
    };
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/api/tasks/:id/logs', async (req, reply) => {
    const { id } = req.params;
    const { scope, subtaskId } = req.query;
    const isTaskScope = scope === 'task' && subtaskId === undefined;
    const isSubtaskScope = scope === 'subtask' && typeof subtaskId === 'string' && subtaskId.trim().length > 0;
    if ((!isTaskScope && !isSubtaskScope) || Object.keys(req.query).some((key) => key !== 'scope' && key !== 'subtaskId')) {
      return reply.code(400).send({ error: '任务级日志仅接受 scope=task，子任务日志须提供 scope=subtask 和非空 subtaskId' });
    }
    if (!store.getTask(id)) {
      return reply.code(404).send({ error: '任务不存在' });
    }
    if (isSubtaskScope && store.getSubtask(subtaskId)?.taskId !== id) {
      return reply.code(404).send({ error: '子任务不存在或不属于当前任务' });
    }
    return store.listLogsBySource(id, isSubtaskScope ? subtaskId : null);
  });
}

export function registerTaskActionRoutes(app: FastifyInstance): void {
  app.get<{ Params: { id: string } }>('/api/tasks/:id/messages', async (req, reply) => {
    const { id } = req.params;
    if (!store.getTask(id)) {
      return reply.code(404).send({ error: '找不到任务' });
    }
    const cards = actionCards(id);
    return store.listMessages(id).map((message) => publicChatMessage(withSupervisorAction(message, undefined, cards)));
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id/chat-sessions', async (req, reply) => {
    const { id } = req.params;
    if (!store.getTask(id)) {
      return reply.code(404).send({ error: '找不到任务' });
    }
    return listSupervisorChatSessions(id);
  });

  app.delete<{ Params: { id: string; workerId: string } }>('/api/tasks/:id/chat-sessions/:workerId', async (req, reply) => {
    try {
      deleteSupervisorChatSession(req.params.id, req.params.workerId);
      return { ok: true };
    } catch (err) {
      if (err instanceof ChatRequestError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id/chat', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return supervisorChatSnapshot(req.params.id);
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/chat', async (req, reply) => {
    const input = readChatInput(req.body);
    if (!('delivery' in input)) return chatWithSupervisor(req.params.id, input);
    const result = await deliverSupervisorChat(req.params.id, input);
    if (result.status === 'rejected') return reply.code(409).send({ ...result, code: 'STEER_REJECTED' });
    if (['queued', 'running', 'sending', 'unknown'].includes(result.status)) return reply.code(202).send(result);
    return result;
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/tasks/:id/actions', async (req, reply) => {
    try {
      const receipt = await dispatchSupervisorAction(req.params.id, req.body, true);
      return { ok: true, receipt };
    } catch (err) {
      if (err instanceof ChatRequestError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post<{ Params: { id: string; actionId: string } }>('/api/tasks/:id/actions/:actionId/resume', async (req) => {
    const token = isObject(req.body) ? req.body.token : undefined;
    if (typeof token !== 'string' || !token.trim()) throw new ProposalStoreError('请携带原始排队凭据', 409);
    const receipt = await resumeSupervisorAction(req.params.id, req.params.actionId, token);
    return { ok: true, receipt };
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/resolve-conflict', {
    onRequest: async (req, reply) => assertLocalSameOrigin(req, reply, '仅允许从本机同源调用 CLI 解冲突接口'),
  }, async (req, reply) => {
    const workerId = (req.body as { workerId?: unknown } | null)?.workerId;
    if (typeof workerId !== 'string' || !workerId.trim()) {
      return reply.code(400).send({ error: '请选择用于解决合并冲突的工人' });
    }
    try {
      await resolveConflictWithCli(req.params.id, workerId.trim());
      return { ok: true };
    } catch (error) {
      if (error instanceof ConflictRequestError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      throw error;
    }
  });

  // 架构师和界面均使用完整正文与子任务清单发布方案。
  app.post('/api/tasks/:id/proposal', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = store.getTask(id);
    if (!task) {
      return reply.code(404).send({ error: '找不到任务' });
    }
    if (hasActiveTaskRun(id)) {
      return reply.code(409).send({ error: '任务正在执行，请在本轮结束后提交方案' });
    }
    assertSupervisorChatIdle(id);
    const body = (req.body ?? {}) as { proposalVersion?: number; proposalMarkdown: string; subtasks: ProposalSubtaskInput[] };
    if (body.proposalVersion !== task.proposalVersion && !(task.proposalVersion === 0 && body.proposalVersion === undefined)) {
      throw new ProposalStoreError('方案已变更或缺少版本，请刷新后携带原方案版本重新提交', 409);
    }
    const result = await publishTaskProposal(task, body.proposalMarkdown, body.subtasks, '架构师');
    return { ...result, subtasks: result.subtasks.map(publicSubtask) };
  });

  // 手动启动 CLI 规划
  app.post('/api/tasks/:id/plan', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { workerId?: string };
    startCliPlanner(id, body.workerId || 'codex-main');
    return { ok: true };
  });

  // 待审改派推进整版，已打开的旧审批页须刷新。
  app.patch('/api/subtasks/:subtaskId', async (req, reply) => {
    const { subtaskId } = req.params as { subtaskId: string };
    const subtask = store.getSubtask(subtaskId);
    if (!subtask) return reply.code(404).send({ error: '找不到子任务' });
    const body = req.body as { workerId: string } | null;
    const version = requestedProposalVersion(body);
    store.reassignPendingSubtask(subtask.taskId, version, subtaskId, body?.workerId ?? '');
    emitTaskUpdated(subtask.taskId);
    return publicSubtask(store.getSubtask(subtaskId)!);
  });

  // 先原子认领待审版本，只有认领成功的请求启动相应轮次。
  app.post('/api/tasks/:id/approve', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = store.getTask(id);
    if (!task) {
      return reply.code(404).send({ error: '找不到任务' });
    }
    if (hasActiveTaskRun(id)) {
      return reply.code(409).send({ error: '任务正在执行，无法重复启动轮次' });
    }
    assertSupervisorChatIdle(id);
    const version = requestedProposalVersion(req.body);
    const comment = isObject(req.body) && typeof req.body.comment === 'string' ? req.body.comment : '';
    if (task.status !== 'PENDING_APPROVAL' || task.proposalVersion !== version) {
      throw new ProposalStoreError('方案版本或任务状态已变更，请刷新后重试', 409);
    }
    const repo = store.getRepo(task.repoId);
    if (!repo) throw new ProposalStoreError('找不到任务所属仓库', 404);
    await validateTargetSha(task, repo);
    // 读取 Git 期间监工可能开始对话，附件和配置也可能发生变更。
    assertSupervisorChatIdle(id);
    validateApprovalInput(task);
    if (!task.approvalSnapshot?.verifyCommand && (!isObject(req.body) || req.body.allowUnverified !== true)) {
      throw new ProposalStoreError('本版未配置验收命令，请明确确认允许无命令自动合入', 409);
    }
    const approved = store.approveProposal(id, version, comment);
    store.appendLog(id, 'info', `方案已批准${comment ? `（备注：${comment}）` : ''}，开始自动派活`);
    emitTaskUpdated(id);
    void runApprovedTask(approved);
    return { ok: true };
  });

  // 打回意见仅写入请求所见的待审版本，并按默认架构师自动重新规划。
  app.post('/api/tasks/:id/reject', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = store.getTask(id);
    if (!task) {
      return reply.code(404).send({ error: '找不到任务' });
    }
    if (hasActiveExecution(id)) {
      return reply.code(409).send({ error: '任务正在执行或规划，请在本轮结束后打回方案' });
    }
    assertSupervisorChatIdle(id);
    const version = requestedProposalVersion(req.body);
    const comment = isObject(req.body) && typeof req.body.comment === 'string' ? req.body.comment : '';
    const updated = store.rejectProposal(id, version, comment);
    store.appendLog(id, 'warn', `方案被打回：${updated.approvalComment}`);
    emitTaskUpdated(id);
    const plannerWorkerId = resolveAutoPlannerWorker(updated.architectDriver);
    if (!plannerWorkerId) {
      store.appendLog(id, 'info', '当前任务为手动规划模式，请在右侧选择 CLI 出方案或手动提交新方案');
    } else if (store.getWorker(plannerWorkerId)?.status === 'AVAILABLE') {
      startCliPlanner(id, plannerWorkerId);
    } else {
      store.appendLog(id, 'warn', `默认规划工人 (${plannerWorkerId}) 当前不可用，请在右侧手动选择其他 CLI 出方案`);
    }
    return updated;
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/pause', async (req) => {
    const { task, pausedSubtasks, draining } = await pauseRunningTask(req.params.id);
    return { ok: true, status: task.status, pausedSubtasks, draining };
  });

  app.post('/api/tasks/pause-all', async (req) => {
    const result = await pauseAllRunningTasks(readBatchRepoId(req.body));
    return { ok: true, ...result };
  });

  app.post('/api/tasks/resume-all', async (req) => {
    const result = resumeAllPausedTasks(readBatchRepoId(req.body));
    return { ok: true, ...result };
  });

  // 恢复既有的审批轮次，由调度器同步核对状态、轮次和清单。
  app.post('/api/tasks/:id/resume', async (req) => {
    const { id } = req.params as { id: string };
    resumeApprovedTask(id);
    return { ok: true };
  });

  // 清空方案与明细，提交解绑事务后处理旧执行现场。
  app.post('/api/tasks/:id/reset-proposal', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = store.getTask(id);
    if (!task) {
      return reply.code(404).send({ error: '任务不存在' });
    }
    if (task.status === 'RUNNING' || task.status === 'PLANNING' || task.status === 'VERIFYING' || hasActiveExecution(id)) {
      return reply.code(409).send({ error: '任务正在运行或规划中，无法清空方案' });
    }
    assertDeliverySettled(task);
    assertSupervisorChatIdle(id);
    const { task: updated, previous } = store.resetProposal(id, {
      expectedVersion: task.proposalVersion, expectedStatus: task.status,
    });
    store.appendLog(id, 'warn', '已一键清空方案与子任务 DAG，任务重置为 NEW 可重新设计');
    emitTaskUpdated(id);
    await cleanupPreviousExecution(previous);
    return updated;
  });

  // 数据库确认删除后再清理附件和受管执行现场。
  app.delete('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = store.getTask(id);
    if (!task) {
      return reply.code(404).send({ error: '任务不存在' });
    }
    try {
      checkSiyuanTaskBusy(id);
    } catch (error) {
      if (!(error instanceof SiyuanError)) throw error;
      return reply.code(error.statusCode).send({ error: error.message });
    }
    if (task.status === 'RUNNING' || task.status === 'PLANNING' || task.status === 'VERIFYING' || hasActiveExecution(id)) {
      return reply.code(409).send({ error: '任务正在运行或规划中，请等暂停或结束后再删除' });
    }
    assertDeliverySettled(task);
    assertSupervisorChatIdle(id);
    const previous = store.deleteTaskWithResources(id, { expectedVersion: task.proposalVersion, expectedStatus: task.status });
    if (!previous) return reply.code(404).send({ error: '任务不存在' });
    const attachDir = path.join(DATA_DIR, 'attachments', id);
    fs.rmSync(attachDir, { recursive: true, force: true });
    emitTaskUpdated(id);
    await cleanupPreviousExecution(previous);
    return { ok: true };
  });
}
