export type EngineType = 'codex' | 'kimi' | 'agy' | 'custom';
export const REASONING_EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export type NonEmptyReasoningEffort = Exclude<ReasoningEffort, ''>;

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return REASONING_EFFORTS.some((effort) => effort === value);
}

/** 模型标识允许空格和 Unicode，作为单个 CLI 参数传递时不能含控制字符。 */
export function isCliModel(value: unknown): value is string {
  return typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value);
}

export interface CliModelOption {
  id: string;
  label: string;
  isDefault?: boolean;
  supportedEfforts?: NonEmptyReasoningEffort[];
  defaultEffort?: NonEmptyReasoningEffort;
}

export interface CliModelCatalogEntry {
  engine: EngineType;
  workerIds: string[];
  models: CliModelOption[];
  defaultModel: string | null;
  supportedEfforts: NonEmptyReasoningEffort[];
  source: 'cli' | 'config' | 'fallback';
  loadedAt: string;
  error?: string;
}

export interface CliModelCatalog {
  loadedAt: string;
  engines: Record<EngineType, CliModelCatalogEntry>;
}

export type CliUsageSource = 'subtask' | 'planner' | 'supervisor_chat' | 'subtask_resume' | 'conflict' | 'standalone_chat';

export interface CliUsageRecordInput {
  engine: EngineType;
  workerId: string;
  taskId?: string | null;
  subtaskId?: string | null;
  source: CliUsageSource;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  exitCode?: number;
}

export interface CliUsageRecord extends Required<CliUsageRecordInput> {
  id: number;
  createdAt: string;
}

export interface CliLocalModelStats {
  model: string;
  runs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface CliLocalUsageStats {
  totalRuns: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  lastUsedAt: string | null;
  byModel: CliLocalModelStats[];
}

export interface QuotaWindow {
  label: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  windowDurationMins?: number | null;
  detail?: string;
}

export interface CliCreditsInfo {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface CliUsageSummary {
  engine: EngineType;
  workerIds: string[];
  /** 提供配额读数或耗尽记录的实例。其他实例可能使用不同的账户。 */
  quotaWorkerId?: string;
  planType?: string | null;
  quotaStatus: 'available' | 'partial' | 'exhausted' | 'unavailable';
  remainingSummary: string;
  windows: QuotaWindow[];
  credits?: CliCreditsInfo | null;
  localStats: CliLocalUsageStats;
  lastQuotaErrorAt?: string | null;
  fetchedAt: string;
  error?: string | null;
}

export interface CliUsageResponse {
  fetchedAt: string;
  items: CliUsageSummary[];
}

export type PermissionMode = 'read-only' | 'workspace-write';
export type WorkerStatus = 'AVAILABLE' | 'AUTH_EXPIRED' | 'DISABLED';

export type TaskStatus =
  | 'NEW'
  | 'PLANNING'
  | 'PENDING_APPROVAL'
  | 'RUNNING'
  | 'VERIFYING'
  | 'PAUSED'
  | 'PAUSED_QUOTA'
  | 'PAUSED_ATTENTION'
  | 'DONE'
  | 'FAILED';

export type SubtaskStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'VERIFYING'
  | 'PAUSED'
  | 'PAUSED_QUOTA'
  | 'FAILED'
  | 'DONE';

export interface RepoRecord {
  id: string;
  name: string;
  path: string;
  defaultBranch: string;
  verifyCommand: string;
  createdAt: string;
}

export interface RepoBranchesPayload {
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

export interface RepoInspectPayload {
  path: string;
  mode: 'single' | 'multi' | 'none';
  isGitRepo: boolean;
  repos: RepoInspectEntry[];
}

export interface WorkerProfile {
  id: string;
  name: string;
  engine: EngineType;
  commandPath: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  permission: PermissionMode;
  maxConcurrency: number;
  extraArgs: string[];
  envVars: Record<string, string>;
  systemPrompt: string;
  status: WorkerStatus;
  lastError: string | null;
  createdAt: string;
}

export interface MergeConflictInfo {
  sourceBranch: string;
  targetBranch: string;
  conflictFiles: string[];
}

/** 供用户批准的执行输入，摘要覆盖需求和附件，空目标只用于非 Git 规划或历史内部调用。 */
export interface ApprovalSnapshot {
  targetSha: string | null;
  targetBranch: string;
  verifyCommand: string;
  inputDigest: string;
  contentDigest: string | null;
  attachmentCount: number;
  overlaps: string[];
}

export type DeliveryKind = 'implement' | 'review' | 'verify';
export type ReviewVerdict = 'PASS' | 'REJECT' | 'UNKNOWN';

export interface TaskRecord {
  approvalSnapshot?: ApprovalSnapshot | null;
  id: string;
  repoId: string;
  /** 任务目标分支（为空时回退仓库默认分支或 main）。 */
  targetBranch: string | null;
  title: string;
  requirement: string;
  architectDriver: string;
  status: TaskStatus;
  proposalMarkdown: string;
  proposalVersion: number;
  /** 当前轮次获批的方案版本，尚未批准或缺少历史审批凭据时为空。 */
  approvedProposalVersion: number | null;
  /** 批准方案时随机生成的任务执行轮次标识。 */
  executionRunId: string | null;
  approvalComment: string;
  integrationBranch: string | null;
  mergeCommit: string | null;
  conflictInfo: MergeConflictInfo | null;
  summaryReport: string;
  /** 任务所属的思源笔记本 ID，未分组时为空。 */
  siyuanNotebookId: string | null;
  /** 任务所属的规范化思源服务地址，未分组时为空。 */
  siyuanBaseUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskAttachment {
  id: string;
  taskId: string;
  filename: string;
  mimeType: string;
  size: number;
  filePath: string;
  createdAt: string;
}

export type ChatAttachmentMetadata = Omit<TaskAttachment, 'filePath'>;

export interface SubtaskRecord {
  kind: DeliveryKind;
  requiredPaths: string[];
  acceptance: string;
  verdict: ReviewVerdict | null;
  checkedTree: string | null;
  reviewSummary: string;
  id: string;
  taskId: string;
  /** 此子任务所属的方案版本，无法确认历史归属时为空。 */
  proposalVersion: number | null;
  /** 子任务的执行现场标识，更换返工现场时重新生成。 */
  executionId: string | null;
  /** 本次执行基线的完整 Git 提交 SHA，尚未绑定基线时为空。 */
  baseSha: string | null;
  /** 本次执行通过审查的完整 Git 提交 SHA，尚未通过时为空。 */
  reviewedSha: string | null;
  wave: number;
  title: string;
  prompt: string;
  workerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  ownedPaths: string[];
  worktreePath: string | null;
  branchName: string | null;
  sessionId: string | null;
  reassignedFrom: string | null;
  reassignedAt: string | null;
  status: SubtaskStatus;
  retryCount: number;
  maxRetries: number;
  lastOutput: string;
  diffText: string;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 调用方读取方案时所见的版本与状态，供事务校验。 */
export interface ProposalExpectation {
  expectedVersion: number;
  expectedStatus: TaskStatus;
}

/** 变更前的任务和子任务快照，供调用方定位所属分支和工作树。 */
export interface TaskGitResources {
  task: TaskRecord;
  subtasks: SubtaskRecord[];
}

export interface RunLogEntry {
  id: number;
  taskId: string;
  subtaskId: string | null;
  workerId: string | null;
  level: 'info' | 'stdout' | 'stderr' | 'warn' | 'error';
  message: string;
  createdAt: string;
}

export type TaskChatMode = 'diagnose' | 'subtask_resume';

export interface TaskChatInput {
  message: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  mode?: TaskChatMode;
  workerId?: string;
  subtaskId?: string;
  resetSession?: boolean;
}

export interface ChatSession {
  taskId: string;
  workerId: string;
  sessionId: string;
  updatedAt: string;
}

/** 卡片生成时或人工发起时看到的方案与现场，修改时间用来区分同一现场的多次返工。 */
export interface ActionBinding {
  actionId: string;
  proposalVersion: number;
  executionRunId: string | null;
  executionId: string | null;
  revision: string;
}

/** 已应用仅表示派工指令已写入，执行结果仍由子任务提供。 */
export interface ActionReceipt {
  actionId: string;
  subtaskId: string | null;
  status: 'offered' | 'queued' | 'applied' | 'failed' | 'interrupted' | 'superseded';
  detail: string;
}

export type SupervisorAction =
  | { type: 'rework_subtask'; subtaskId: string; instruction: string; sessionMode?: 'resume' | 'fresh' }
  | { type: 'reassign_subtask'; subtaskId: string; targetWorkerId: string; instruction?: string }
  | {
      type: 'update_proposal';
      proposalMarkdown: string;
      /** 完整的子任务清单；历史纯正文动作没有此字段。 */
      subtasks?: ProposalSubtaskInput[];
    };

export type MessageDeliveryMode = 'immediate' | 'queue' | 'interrupt';
export type TurnTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type MessageDeliveryStatus = 'queued' | 'running' | TurnTerminalStatus;

export interface TaskMessage {
  id: number;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  taskId: string;
  subtaskId: string | null;
  workerId: string | null;
  mode: TaskChatMode;
  role: 'user' | 'assistant';
  content: string;
  action?: SupervisorAction & { binding?: ActionBinding; receipt?: ActionReceipt };
  requestId?: string;
  turnId?: string;
  deliveryMode?: MessageDeliveryMode;
  deliveryStatus?: MessageDeliveryStatus;
  deliveryVersion?: number;
  attachments?: ChatAttachmentMetadata[];
  createdAt: string;
}

export interface EnqueueMessageInput {
  requestId: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  subtaskId: string | null;
  workerId: string;
  mode: TaskChatMode;
  content: string;
  deliveryMode: MessageDeliveryMode;
  attachmentIds?: readonly string[];
}

export interface StoredTurn {
  userMessage: TaskMessage;
  assistantMessage: TaskMessage | null;
}

export interface ProposalSubtaskInput {
  kind?: DeliveryKind;
  /** 必须实际变更的具体文件，均须在授权范围内。 */
  requiredPaths?: string[];
  /** 可由审查者独立检查的验收条件。 */
  acceptance?: string;
  title: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  prompt: string;
  wave?: number;
  workerId: string;
  ownedPaths?: string[];
  maxRetries?: number;
}

export type Settings = Record<string, string>;

export interface SiyuanNotebook {
  id: string;
  name: string;
  closed: boolean;
}

export interface SiyuanTaskDoc {
  docId: string;
  path: string;
}

export interface SiyuanPulledDoc extends SiyuanTaskDoc {
  markdown: string;
}

/** 思源任务分组，由服务地址和笔记本 ID 共同确定。 */
export interface SiyuanTaskGroup {
  baseUrl: string;
  notebookId: string;
}

/** 推送冲突的原因，供调用方决定是否可提供强制推送。 */
export type SiyuanConflictType = 'bodyMismatch' | 'concurrent' | 'targetOwnership';

/** 需要核对远端结果的文档创建记录。 */
export interface SiyuanPendingCreate {
  /** 创建前预留的远端文档 ID，旧记录可能缺少。 */
  docId?: string;
  path: string;
  markdownDigest: string;
  /** 创建时正文的版本化规范摘要，用于核对经过思源重排的旧版本。 */
  canonicalDigest?: string;
  createdAt: string;
}

/** 思源任务关联及同步状态。 */
export interface SiyuanTaskBinding extends SiyuanTaskGroup {
  /** 尚未绑定远端文档时为空。 */
  docId: string | null;
  pendingCreate: SiyuanPendingCreate | null;
  /** 旧关联保留期间，新笔记本中待核验的创建记录。 */
  pendingReplacement?: (SiyuanPendingCreate & { notebookId: string }) | null;
  /** 上一次成功推送后远端正文的摘要，尚未取得时为空。 */
  lastPushedDigest: string | null;
  /** 上一次成功推送的本地正文摘要，旧绑定可能没有记录。 */
  lastPushedInputDigest?: string | null;
}

/** 最近一次成功拉取的文档内容。 */
export interface SiyuanTaskSnapshot extends SiyuanPulledDoc {
  pulledAt: string;
}
