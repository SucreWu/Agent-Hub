import type { CliModelCatalog, CliUsageResponse, ReasoningEffort } from '../../server/src/types';

export type {
  CliCreditsInfo, CliLocalModelStats, CliLocalUsageStats, CliModelCatalog, CliModelCatalogEntry,
  CliModelOption, CliUsageResponse, CliUsageSummary, NonEmptyReasoningEffort, QuotaWindow, ReasoningEffort,
} from '../../server/src/types';

export interface RepoRecord {
  id: string;
  name: string;
  path: string;
  defaultBranch: string;
  verifyCommand: string;
}

export interface RepoBranchesResponse {
  repoId: string;
  defaultBranch: string;
  isGitRepo: boolean;
  currentBranch: string | null;
  branches: string[];
}

export interface RepoInspectEntry {
  name: string;
  path: string;
  currentBranch: string | null;
  branches: string[];
  suggestedDefaultBranch: string;
  alreadyAdded: boolean;
}

export interface RepoInspectResponse {
  path: string;
  mode: 'single' | 'multi' | 'none';
  isGitRepo: boolean;
  repos: RepoInspectEntry[];
}

export type RepoPickDirectoryResponse = {
  cancelled: boolean;
  path: string | null;
};

export interface CreateRepoInput {
  name: string;
  path: string;
  defaultBranch?: string;
  verifyCommand?: string;
}

export interface UpdateRepoInput {
  name?: string;
  defaultBranch?: string;
  verifyCommand?: string;
}

export interface TaskRecord {
  id: string;
  repoId: string;
  /** 任务目标分支，未指定或旧记录时可能为空。 */
  targetBranch?: string | null;
  title: string;
  requirement: string;
  architectDriver: string;
  status: string;
  proposalMarkdown: string;
  proposalVersion: number;
  approvedProposalVersion?: number | null;
  approvalSnapshot?: {
    targetBranch: string;
    targetSha: string | null;
    verifyCommand: string;
    attachmentCount: number;
    overlaps: string[];
  } | null;
  approvalComment: string;
  integrationBranch: string | null;
  conflictInfo?: { sourceBranch: string; targetBranch: string; files: string[] } | null;
  mergeCommit: string | null;
  summaryReport: string;
  /** 任务所属的思源笔记本 ID，未分组时为 null。 */
  siyuanNotebookId: string | null;
  /** 任务所属的规范化思源服务地址，未分组时为 null。 */
  siyuanBaseUrl: string | null;
  updatedAt: string;
}

export interface TaskAttachment {
  id: string;
  taskId: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

export type PlannerWorker = 'agy-coder' | 'codex-main' | 'kimi-coder';

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  '': '默认', low: '低 (low)', medium: '中 (medium)', high: '高 (high)', xhigh: '超高 (xhigh)', max: '极限 (max)',
};

export interface ModelConfig {
  model: string;
  reasoningEffort: ReasoningEffort;
}

export interface WorkerProfile {
  id: string;
  name: string;
  engine: 'codex' | 'kimi' | 'agy' | 'custom';
  commandPath: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  permission: 'read-only' | 'workspace-write';
  maxConcurrency: number;
  envVars: Record<string, string>;
  extraArgs: string[];
  systemPrompt: string;
  status: string;
  lastError: string | null;
}

export interface ChatSession {
  taskId: string;
  workerId: string;
  sessionId: string;
  updatedAt: string;
}

type DeliveryMode = 'immediate' | 'queue' | 'steer';
type DeliveryStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  | 'sending' | 'accepted' | 'rejected' | 'unknown';

export interface TaskMessage {
  model?: string;
  reasoningEffort?: ReasoningEffort;
  id: number;
  taskId: string;
  subtaskId: string | null;
  workerId: string | null;
  mode: 'diagnose' | 'subtask_resume';
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  action?: unknown;
  requestId?: string;
  turnId?: string;
  deliveryMode?: DeliveryMode;
  deliveryStatus?: DeliveryStatus;
  deliveryVersion?: number;
  deliveryError?: string;
  attachments?: TaskAttachment[];
}

export interface ChatTurn {
  turnId: string;
  messageId: number;
  requestId: string;
  workerId: string | null;
  subtaskId: string | null;
  delivery: DeliveryMode;
  status: DeliveryStatus;
  version: number;
  steer?: 'starting' | 'ready' | 'queue_only' | 'ending';
  assistantMessageId?: number;
  error?: string;
}

export interface ChatCursor {
  taskId: string;
  streamId: string;
  seq: number;
}

export interface ChatSnapshot extends ChatCursor {
  activeTurn: (ChatTurn & { partialText: string }) | null;
  queue: ChatTurn[];
}

export type ChatInput = Partial<ModelConfig> & {
  requestId: string;
  message: string;
  workerId: string;
  subtaskId?: string | null;
  attachmentIds?: string[];
} & ({ delivery: 'queue' } | { delivery: 'steer'; expectedTurnId: string });

interface ChatDeliveryReply {
  delivery: DeliveryMode;
  status: DeliveryStatus;
  message: TaskMessage;
  error?: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly conflictType?: string,
  ) {
    super(message);
  }
}

export function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export async function api<T>(
  url: string,
  init?: RequestInit,
  { allowNull = false, idempotencyKey }: { allowNull?: boolean; idempotencyKey?: string } = {},
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (idempotencyKey && !headers.has('Idempotency-Key')) {
    headers.set('Idempotency-Key', idempotencyKey);
  }
  const response = await fetch(url, { ...init, headers }).catch((err) => {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new Error('无法连接 Agent Hub 服务');
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message = typeof data?.message === 'string' ? data.message : data?.error;
    throw new ApiError(
      typeof message === 'string' ? message : `请求失败（HTTP ${response.status}）`,
      response.status,
      typeof data?.code === 'string' ? data.code : undefined,
      typeof data?.conflictType === 'string' ? data.conflictType : undefined,
    );
  }
  if (data === undefined || (data === null && !allowNull)) throw new Error('服务返回了无效的数据');
  return data as T;
}

export function inspectRepoDirectory(path: string, signal?: AbortSignal): Promise<RepoInspectResponse> {
  return api<RepoInspectResponse>('/api/repos/inspect', {
    method: 'POST',
    body: JSON.stringify({ path }),
    signal,
  });
}

export function pickRepoDirectory(initialPath?: string, signal?: AbortSignal): Promise<RepoPickDirectoryResponse> {
  return api<RepoPickDirectoryResponse>('/api/repos/pick-directory', {
    method: 'POST',
    body: JSON.stringify(initialPath ? { initialPath } : {}),
    signal,
  });
}

export function fetchRepoBranches(repoId: string, signal?: AbortSignal): Promise<RepoBranchesResponse> {
  return api<RepoBranchesResponse>(`/api/repos/${encodeURIComponent(repoId)}/branches`, { signal });
}

export function createRepo(input: CreateRepoInput): Promise<RepoRecord> {
  return api<RepoRecord>('/api/repos', { method: 'POST', body: JSON.stringify(input) });
}

export function updateRepo(repoId: string, patch: UpdateRepoInput): Promise<RepoRecord> {
  return api<RepoRecord>(`/api/repos/${encodeURIComponent(repoId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteRepo(repoId: string): Promise<{ ok: true }> {
  return api<{ ok: true }>(`/api/repos/${encodeURIComponent(repoId)}`, { method: 'DELETE' });
}

function chatUrl(taskId: string) {
  return `/api/tasks/${encodeURIComponent(taskId)}/chat`;
}

export function getChatSnapshot(taskId: string, signal?: AbortSignal) {
  return api<ChatSnapshot>(chatUrl(taskId), { signal });
}

export function getChatHistory(taskId: string, signal?: AbortSignal) {
  return api<TaskMessage[]>(`/api/tasks/${encodeURIComponent(taskId)}/messages`, { signal, cache: 'no-store' });
}

export function deliverChat(taskId: string, input: ChatInput) {
  return api<ChatDeliveryReply>(chatUrl(taskId), { method: 'POST', body: JSON.stringify(input) });
}

function chatSessionsUrl(taskId: string) {
  return `/api/tasks/${encodeURIComponent(taskId)}/chat-sessions`;
}

export function getChatSessions(taskId: string, signal?: AbortSignal) {
  return api<ChatSession[]>(chatSessionsUrl(taskId), { signal });
}

export function deleteChatSession(taskId: string, workerId: string) {
  return api<{ ok: true }>(`${chatSessionsUrl(taskId)}/${encodeURIComponent(workerId)}`, { method: 'DELETE' });
}

export function fetchCliModels(signal?: AbortSignal) {
  return api<CliModelCatalog>('/api/cli/models', { signal });
}

export function fetchCliUsage(refresh = false, signal?: AbortSignal) {
  return api<CliUsageResponse>(`/api/cli/usage${refresh ? '?refresh=1' : ''}`, { cache: 'no-store', signal });
}

export function planTask(
  taskId: string,
  workerId: string,
  configOrKey?: Partial<ModelConfig> | string,
  idempotencyKey = typeof configOrKey === 'string' ? configOrKey : createIdempotencyKey(),
) {
  const config = typeof configOrKey === 'string' ? undefined : configOrKey;
  return api<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/plan`, {
    method: 'POST',
    body: JSON.stringify({ workerId, model: config?.model?.trim() || undefined, reasoningEffort: config?.reasoningEffort || undefined }),
  }, { idempotencyKey });
}

export type ProposalChange =
  | { type: 'approve' | 'reject'; comment: string; allowUnverified?: boolean }
  | ({ type: 'assign'; subtaskId: string; workerId: string } & Partial<ModelConfig>)
  | ({ type: 'configure'; subtaskId: string } & Partial<ModelConfig>);

function patchSubtask(
  subtaskId: string,
  patch: Partial<ModelConfig> & { workerId?: string; proposalVersion?: number },
  idempotencyKey = createIdempotencyKey(),
) {
  return api(`/api/subtasks/${encodeURIComponent(subtaskId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  }, { idempotencyKey });
}

export function updateSubtaskModelConfig(subtaskId: string, patch: Partial<ModelConfig>) {
  return patchSubtask(subtaskId, patch);
}

export function submitProposalChange(
  task: Pick<TaskRecord, 'id' | 'proposalVersion'>,
  change: ProposalChange,
  idempotencyKey = createIdempotencyKey(),
) {
  const { proposalVersion } = task;
  if (change.type === 'assign' || change.type === 'configure') {
    const { type, subtaskId, ...patch } = change;
    return patchSubtask(subtaskId, { ...patch, proposalVersion }, idempotencyKey);
  }
  return api(`/api/tasks/${encodeURIComponent(task.id)}/${change.type}`, {
    method: 'POST',
    body: JSON.stringify({ comment: change.comment, proposalVersion,
      allowUnverified: change.type === 'approve' && change.allowUnverified ? true : undefined }),
  }, { idempotencyKey });
}

export function resolveTaskConflict(taskId: string, workerId: string, idempotencyKey = createIdempotencyKey()) {
  return api<{ ok: true }>(`/api/tasks/${encodeURIComponent(taskId)}/resolve-conflict`, {
    method: 'POST',
    body: JSON.stringify({ workerId }),
  }, { idempotencyKey });
}

export interface PauseTaskResult {
  ok: true;
  status: string;
  pausedSubtasks: number;
  draining: boolean;
}

export interface BatchPauseResult {
  ok: true;
  pausedIds: string[];
  failed: Array<{ taskId: string; error: string }>;
}

export interface BatchResumeResult {
  ok: true;
  resumedIds: string[];
  failed: Array<{ taskId: string; error: string }>;
}

export function pauseTask(taskId: string, idempotencyKey = createIdempotencyKey()) {
  return api<PauseTaskResult>(`/api/tasks/${encodeURIComponent(taskId)}/pause`, { method: 'POST', body: '{}' }, { idempotencyKey });
}

export function pauseAllTasks(repoId?: string, idempotencyKey = createIdempotencyKey()) {
  return api<BatchPauseResult>('/api/tasks/pause-all', {
    method: 'POST',
    body: JSON.stringify(repoId ? { repoId } : {}),
  }, { idempotencyKey });
}

export function resumeAllTasks(repoId?: string, idempotencyKey = createIdempotencyKey()) {
  return api<BatchResumeResult>('/api/tasks/resume-all', {
    method: 'POST',
    body: JSON.stringify(repoId ? { repoId } : {}),
  }, { idempotencyKey });
}

export function resumeTask(taskId: string, idempotencyKey = createIdempotencyKey()) {
  return api<{ ok: true }>(`/api/tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST', body: '{}' }, { idempotencyKey });
}

export function resetTaskProposal(taskId: string, idempotencyKey = createIdempotencyKey()) {
  return api<TaskRecord>(`/api/tasks/${encodeURIComponent(taskId)}/reset-proposal`, { method: 'POST', body: '{}' }, { idempotencyKey });
}

export function deleteTask(taskId: string, idempotencyKey = createIdempotencyKey()) {
  return api<{ ok: true }>(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' }, { idempotencyKey });
}

export function taskAttachmentsUrl(taskId: string) {
  return `/api/tasks/${encodeURIComponent(taskId)}/attachments`;
}

export function attachmentUrl(id: string) {
  return `/api/attachments/${encodeURIComponent(id)}`;
}

export const MAX_ATTACHMENT_SIZE_MB = 64;
export const MAX_ATTACHMENT_SIZE = MAX_ATTACHMENT_SIZE_MB * 1024 * 1024;

export interface TempAttachment {
  tempId: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

export type UploadAttachmentItem = File | { file: File; tempId?: string };

export interface UploadAttachmentFailure {
  file: File;
  tempId?: string;
  message: string;
}

export function formatFileSize(bytes: number): string {
  const format = (value: number, unit: string) => `${value.toFixed(1).replace(/\.0$/, '')} ${unit}`;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return format(bytes / 1024, 'KB');
  if (bytes < 1024 * 1024 * 1024) return format(bytes / (1024 * 1024), 'MB');
  return format(bytes / (1024 * 1024 * 1024), 'GB');
}

function attachmentStreamInit(file: File): RequestInit {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Attachment-Filename': encodeURIComponent(file.name),
      'X-Attachment-Mime-Type': file.type || 'application/octet-stream',
    },
    body: file,
  };
}

function chatAttachmentsUrl(taskId: string) {
  return `/api/tasks/${encodeURIComponent(taskId)}/chatAttachments`;
}

export function chatAttachmentUrl(taskId: string, id: string) {
  return `${chatAttachmentsUrl(taskId)}/${encodeURIComponent(id)}`;
}

export function uploadChatAttachment(taskId: string, file: File) {
  return api<TaskAttachment>(chatAttachmentsUrl(taskId), attachmentStreamInit(file));
}

export function deleteChatAttachment(taskId: string, id: string) {
  return api<{ ok: true }>(chatAttachmentUrl(taskId, id), { method: 'DELETE' });
}

export async function uploadTempAttachment(file: File): Promise<TempAttachment> {
  if (file.size > MAX_ATTACHMENT_SIZE) throw new Error(`单个附件不能超过 ${MAX_ATTACHMENT_SIZE_MB} MB`);
  return api<TempAttachment>('/api/attachments/temp', attachmentStreamInit(file));
}

export function openTempAttachment(tempId: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/attachments/temp/${encodeURIComponent(tempId)}/open`, {
    method: 'POST',
    body: '{}',
  });
}

export function deleteTempAttachment(tempId: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/attachments/temp/${encodeURIComponent(tempId)}`, { method: 'DELETE' });
}

export function openAttachment(attachmentId: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/attachments/${encodeURIComponent(attachmentId)}/open`, {
    method: 'POST',
    body: '{}',
  });
}

function isTempAttachmentExpired(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes('临时附件已失效') || error.message.includes('HTTP 404');
}

export async function uploadAttachments(taskId: string, items: UploadAttachmentItem[]) {
  const uploaded: TaskAttachment[] = [];
  const failed: UploadAttachmentFailure[] = [];
  for (const item of items) {
    const file = item instanceof File ? item : item.file;
    const tempId = item instanceof File ? undefined : item.tempId;
    try {
      if (file.size > MAX_ATTACHMENT_SIZE) throw new Error(`单个附件不能超过 ${MAX_ATTACHMENT_SIZE_MB} MB`);
      if (tempId) {
        try {
          uploaded.push(await api<TaskAttachment>(taskAttachmentsUrl(taskId), {
            method: 'POST',
            body: JSON.stringify({ tempId }),
          }));
          continue;
        } catch (error) {
          // 临时引用已失效时降级为原始文件流式上传。
          if (!isTempAttachmentExpired(error)) throw error;
        }
      }
      uploaded.push(await api<TaskAttachment>(taskAttachmentsUrl(taskId), attachmentStreamInit(file)));
    } catch (error) {
      failed.push({ file, tempId, message: error instanceof Error ? error.message : '上传失败' });
    }
  }
  return { uploaded, failed };
}

/** 思源笔记本分组。设置中的 siyuanGroups 保存为有序分组数组的 JSON 字符串。 */
export interface SiyuanGroup {
  id: string;
  name: string;
}

/** 思源笔记本（POST /api/siyuan/test 返回的列表项）。 */
export interface SiyuanNotebook extends SiyuanGroup {
  closed: boolean;
}

/** POST /api/siyuan/test 响应：notebookId 为旧版单笔记本配置解析结果，可能为 null。 */
export interface SiyuanTestResult {
  notebookId: string | null;
  notebooks: SiyuanNotebook[];
}

/** GET /api/siyuan/groups 响应：当前思源服务地址与已配置的有序分组。 */
export interface SiyuanGroupsResponse {
  baseUrl: string;
  groups: SiyuanGroup[];
}

/** 最近一次成功拉取的思源文档快照。 */
export interface SiyuanSnapshot {
  docId: string;
  path: string;
  markdown: string;
  pulledAt: string;
}

export type SiyuanBatchDirection = 'push' | 'pull';
export type SiyuanBatchStatus = 'success' | 'skipped' | 'failed';

/** 批量同步响应，逐条返回各任务的同步结果；conflict 表示失败因远端文档冲突（409）导致，可强制覆盖。 */
export interface SiyuanBatchResult {
  results: {
    taskId: string;
    status: SiyuanBatchStatus;
    message?: string;
    conflict?: boolean;
    conflictType?: 'bodyMismatch' | 'concurrent' | 'targetOwnership';
  }[];
}

/** 单任务推送/拉取返回的思源文档信息。 */
export interface SiyuanDocument {
  docId: string;
  path: string;
}

/** 拉取当前思源地址与已保存的有序分组。 */
export function fetchSiyuanGroups() {
  return api<SiyuanGroupsResponse>('/api/siyuan/groups');
}

/** 按仓库和关键字查询任务。 */
export function fetchTasks(filter: { repoId?: string; q?: string } = {}) {
  const params = new URLSearchParams();
  if (filter.repoId) params.set('repoId', filter.repoId);
  if (filter.q) params.set('q', filter.q);
  const query = params.toString();
  return api<TaskRecord[]>(`/api/tasks${query ? `?${query}` : ''}`);
}

/** 调整任务所属分组并返回更新后的任务，传入 null 表示移出分组。 */
export function updateTaskSiyuanGroup(taskId: string, siyuanNotebookId: string | null) {
  return api<TaskRecord>(`/api/tasks/${encodeURIComponent(taskId)}/siyuanGroup`, {
    method: 'PATCH',
    body: JSON.stringify({ siyuanNotebookId }),
  });
}

/** 读取任务的思源文档快照，无快照时返回 null。 */
export function fetchTaskSiyuanDocument(taskId: string): Promise<SiyuanSnapshot | null> {
  return api<SiyuanSnapshot | null>(`/api/tasks/${encodeURIComponent(taskId)}/siyuan/document`, undefined, { allowNull: true });
}

/** 按仓库批量推送或拉取思源文档；force 仅在为 true 时放入请求体，用于强制覆盖远端冲突文档。 */
export function batchSyncSiyuan(input: { repoId: string; direction: SiyuanBatchDirection; taskIds: string[]; force?: boolean }) {
  const { repoId, direction, taskIds, force } = input;
  return api<SiyuanBatchResult>('/api/siyuan/batchSync', {
    method: 'POST',
    body: JSON.stringify(force === true ? { repoId, direction, taskIds, force: true } : { repoId, direction, taskIds }),
  });
}

/** 推送单个任务到思源；force 为 true 时携带 {"force":true} 请求体，强制覆盖远端冲突文档，否则不带请求体。 */
export function pushTaskSiyuan(taskId: string, options?: { force?: boolean }) {
  return api<SiyuanDocument>(`/api/tasks/${encodeURIComponent(taskId)}/siyuan/push`, {
    method: 'POST',
    body: options?.force === true ? JSON.stringify({ force: true }) : undefined,
  });
}
