import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api, ApiError, batchSyncSiyuan, deleteTask, fetchCliModels, fetchCliUsage, fetchSiyuanGroups, fetchTasks,
  pauseTask, planTask, REASONING_EFFORT_LABELS, resetTaskProposal, resolveTaskConflict, resumeTask, submitProposalChange,
  updateSubtaskModelConfig, updateTaskSiyuanGroup, type ProposalChange,
  type CliModelCatalog, type CliUsageResponse, type ModelConfig, type RepoRecord, type SiyuanBatchDirection, type SiyuanBatchResult,
  type SiyuanGroup, type SiyuanGroupsResponse, type TaskRecord, type WorkerProfile,
} from './api';
import { ApprovalPanel } from './ApprovalPanel';
import { HubIcon } from './HubIcon';
import { MissionBoard } from './MissionBoard';
import { ModelControls } from './ModelControls';
import { StandaloneChat } from './StandaloneChat';
import { UsagePanel } from './UsagePanel';
import { NewTaskDialog } from './NewTaskDialog';
import { RunLogs, logMatchesScope, mergeLogEntries, type LogScope, type RunLogEntry } from './RunLogs';
import { SettingsDrawer } from './SettingsDrawer';
import { SiyuanSync } from './SiyuanSync';
import { TaskAttachments } from './TaskAttachments';
import type { ActionReceipt } from '../../server/src/types';
import { TaskChat, useTaskChat, type ActionFeedback, type ReassignAction, type ReassignSource } from './TaskChat';
import { useHubEvents } from './useHubEvents';
import { WorkerAssignment, type WorkerAssignmentRecord } from './WorkerAssignment';

interface SubtaskRecord extends WorkerAssignmentRecord, Partial<ModelConfig> {
  id: string;
  executionId?: string | null;
  updatedAt?: string;
  wave: number;
  title: string;
  prompt: string;
  ownedPaths: string[];
  kind?: 'implement' | 'review' | 'verify';
  requiredPaths?: string[];
  acceptance?: string;
  verdict?: 'PASS' | 'REJECT' | 'UNKNOWN' | null;
  checkedTree?: string | null;
  reviewSummary?: string | null;
  status: string;
  sessionId: string | null;
  diffText: string;
  lastOutput: string;
  errorMessage: string | null;
}

interface TaskDetail {
  deliveryPending?: boolean;
  verification?: {
    candidateSha: string;
    tree: string;
    result: 'passed' | 'failed' | 'aborted';
    exitCode: number | null;
    verifyCommand: string;
    summary: string;
    createdAt: string;
  } | null;
  task: TaskRecord & { executionRunId?: string | null };
  actionReceipts?: (ActionReceipt & {
    recovery?: { token: string; workerId: string; kind: string; instruction: string };
  })[];
  subtasks: SubtaskRecord[];
  logs: RunLogEntry[];
  plannerRunning?: boolean;
  /** 服务端正在排空并进入暂停（draining）时为 true。 */
  pausing?: boolean;
}

type ConflictInfo = NonNullable<TaskRecord['conflictInfo']>;
type TaskDetailResponse = Omit<TaskDetail, 'task'> & {
  task: Omit<TaskDetail['task'], 'conflictInfo'> & {
    conflictInfo?: (Pick<ConflictInfo, 'sourceBranch' | 'targetBranch'> & { files?: string[]; conflictFiles?: string[] }) | null;
  };
};

interface TaskLogs {
  taskId: string;
  entries: RunLogEntry[];
  error: string;
}

interface LogSelection {
  taskId: string;
  proposalVersion: number;
  scope: LogScope;
}

interface LogViewState {
  selection: LogSelection;
  entries: RunLogEntry[];
  loading: boolean;
  error: string;
}

function createLogView(task: TaskRecord, scope: LogScope): LogViewState {
  return {
    selection: { taskId: task.id, proposalVersion: task.proposalVersion, scope },
    entries: [],
    loading: scope !== 'all',
    error: '',
  };
}

type Theme = 'dark' | 'light';
const themeKey = 'agent-hub-theme';
const searchDelay = 280;
const batchLimit = 20;
const batchLabels = { push: '推送到思源', pull: '从思源拉取' };

interface TaskFilter {
  repoId: string;
  q: string;
}

interface TaskList {
  filter: TaskFilter;
  tasks: TaskRecord[];
  error?: string;
}

interface GroupMenuState {
  taskId: string;
  anchor: HTMLButtonElement;
  x: number;
  y: number;
}

interface BatchRun {
  filter: TaskFilter;
  repoName: string;
  direction: SiyuanBatchDirection;
  taskIds: string[];
  results: SiyuanBatchResult['results'];
  showSummary?: boolean;
}

function batchScope(q: string) {
  return q ? `搜索「${q}」` : '全部任务';
}

function groupName(group: SiyuanGroup, groups: SiyuanGroup[]) {
  return groups.some((item) => item.id !== group.id && item.name === group.name)
    ? `${group.name}（${group.id}）`
    : group.name;
}

function TaskGroupMenu({ menu, task, config, onClose, onMove }: {
  menu: GroupMenuState;
  task: TaskRecord;
  config: SiyuanGroupsResponse;
  onClose: () => void;
  onMove: (notebookId: string | null) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const targets = [
    ...config.groups.map((group) => ({ id: group.id, name: groupName(group, config.groups) })),
    { id: null, name: '未分组' },
  ];

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    element.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - element.offsetWidth - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - element.offsetHeight - 8))}px`;
    (items()[0] ?? element).focus();
  }, [menu, config]);

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) onClose();
    };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return createPortal(
    <div ref={menuRef} className="task-group-menu" role="menu" tabIndex={-1}
      aria-label={`移动「${task.title}」到分组`}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          if (event.key === 'Escape') event.preventDefault();
          onClose();
          menu.anchor.focus();
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const buttons = items();
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const step = event.key === 'ArrowDown' ? 1 : -1;
          const next = (index + step + buttons.length) % buttons.length;
          const target = event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) : buttons[next];
          target?.focus();
        }
      }}
    >
      <div className="task-group-menu-label" aria-hidden="true">移动到分组</div>
      {targets.map(({ id, name }) => {
        const current = id === task.siyuanNotebookId && (id === null || task.siyuanBaseUrl === config.baseUrl);
        return (
          <button key={id ?? 'ungrouped'} type="button" role="menuitem" tabIndex={-1} disabled={current}
            onClick={() => {
              onClose();
              menu.anchor.focus();
              onMove(id);
            }}
          >
            {name}{current && '（当前）'}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

function initialTheme(): Theme {
  try {
    const stored = window.localStorage.getItem(themeKey);
    if (stored === 'dark' || stored === 'light') return stored;
  } catch {
    // 浏览器禁用本地存储时沿用系统主题。
  }
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function PlanActions({ taskId, workers, modelCatalog, running, onStarted }: {
  taskId: string; workers: WorkerProfile[]; modelCatalog: CliModelCatalog | null;
  running?: boolean; onStarted?: () => void;
}) {
  const [workerId, setWorkerId] = useState('agy-coder');
  const worker = workers.find((item) => item.id === workerId) ?? workers[0];
  const [config, setConfig] = useState<ModelConfig>({ model: '', reasoningEffort: '' });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const submittingRef = useRef(false);
  useEffect(() => setConfig({ model: '', reasoningEffort: '' }), [worker?.id, worker?.engine]);

  if (running) {
    return (
      <div className="plan-actions" role="status">
        <span className="plan-hint">正在调用本地 CLI 生成技术方案… 可在左侧「实时日志」中查看进度，完成后将自动进入待审批状态。</span>
      </div>
    );
  }

  const start = async () => {
    if (!worker || submittingRef.current || pending) return;
    submittingRef.current = true;
    setPending(true);
    setError('');
    try {
      await planTask(taskId, worker.id, config);
      onStarted?.();
    } catch (error) {
      setError(error instanceof Error ? error.message : '提交出方案请求失败');
    } finally {
      submittingRef.current = false;
      setPending(false);
    }
  };

  return (
    <div className="plan-actions">
      <span className="plan-hint">可等待对话窗口提交方案，或调用本地 CLI 出方案。</span>
      <label className="new-task-driver">规划 CLI
        <select aria-label="规划 CLI" value={worker?.id ?? ''} disabled={pending || !workers.length}
          onChange={(event) => setWorkerId(event.target.value)}>
          {!workers.length && <option value="">暂无可用实例</option>}
          {workers.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}
        </select>
      </label>
      {worker && <ModelControls key={worker.id} compact engine={worker.engine} catalog={modelCatalog} {...config}
        inheritedModel={worker.model} inheritedEffort={worker.reasoningEffort} disabled={pending} onChange={setConfig} />}
      <button type="button" className="btn primary" disabled={pending || !worker} onClick={() => void start()}>
        {pending ? '正在提交…' : '生成方案'}
      </button>
      {error && <p className="action-feedback error" role="alert">{error}</p>}
    </div>
  );
}

function canConfigurePaused(taskStatus: string, subtaskStatus: string | undefined) {
  if (taskStatus === 'PAUSED') return subtaskStatus === 'PAUSED';
  return ['PAUSED_ATTENTION', 'PAUSED_QUOTA', 'FAILED'].includes(taskStatus)
    && Boolean(subtaskStatus && ['PENDING', 'FAILED', 'PAUSED_QUOTA'].includes(subtaskStatus));
}

function SubtaskModelBar({ subtask, worker, catalog, editable, locked, onSave }: {
  subtask: SubtaskRecord;
  worker?: WorkerProfile;
  catalog: CliModelCatalog | null;
  editable: boolean;
  locked: boolean;
  onSave: (config: ModelConfig) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<ModelConfig>({
    model: subtask.model ?? '', reasoningEffort: subtask.reasoningEffort ?? '',
  });
  const savedModel = subtask.model ?? '';
  const savedEffort = subtask.reasoningEffort ?? '';
  const hasOverride = Boolean(savedModel || savedEffort);
  const changed = draft.model.trim() !== savedModel || draft.reasoningEffort !== savedEffort;
  const effectiveModel = savedModel || worker?.model || '';
  const effectiveEffort = savedEffort || worker?.reasoningEffort || '';
  const effortText = effectiveEffort ? (REASONING_EFFORT_LABELS[effectiveEffort] ?? effectiveEffort) : '';
  const summaryParts = [effectiveModel, effortText].filter(Boolean);
  const summaryText = summaryParts.length > 0
    ? `${hasOverride ? '已自定义' : '跟随默认'}（${summaryParts.join(' · ')}）`
    : '跟随默认';

  const closeEditor = () => {
    setDraft({ model: savedModel, reasoningEffort: savedEffort });
    setExpanded(false);
  };

  return (
    <div className="subtask-model-bar">
      <div className="subtask-model-summary">
        <span className={`subtask-model-summary-text${hasOverride ? ' custom' : ''}`}>
          模型：{summaryText}
        </span>
        {editable && (
          <button
            type="button"
            className="btn compact subtask-model-toggle"
            disabled={locked}
            aria-expanded={expanded}
            onClick={() => (expanded ? closeEditor() : setExpanded(true))}
          >
            {expanded ? '收起' : '调整模型'}
          </button>
        )}
      </div>
      {editable && expanded && (
        <div className="subtask-model-editor">
          <ModelControls compact engine={worker?.engine ?? 'custom'} catalog={catalog} {...draft}
            inheritedModel={worker?.model} inheritedEffort={worker?.reasoningEffort}
            disabled={locked} onChange={setDraft} />
          <div className="subtask-model-editor-actions">
            {changed && (
              <button type="button" className="btn primary compact" disabled={locked}
                onClick={() => onSave({ ...draft, model: draft.model.trim() })}>保存模型设置</button>
            )}
            <button type="button" className="btn compact" disabled={locked} onClick={closeEditor}>取消</button>
          </div>
        </div>
      )}
    </div>
  );
}

function canReassignSubtask({ status }: SubtaskRecord) {
  return status === 'FAILED' || status === 'PAUSED_QUOTA' || status === 'PAUSED';
}

interface ReassignControlsProps {
  subtasks: SubtaskRecord[];
  workers: WorkerProfile[];
  source: ReassignSource;
  disabled: boolean;
  pending: boolean;
  feedback?: ActionFeedback;
  onAction: (action: ReassignAction, source: ReassignSource) => Promise<boolean>;
}

function ReassignControls({ subtasks, workers, source, disabled, pending, feedback, onAction }: ReassignControlsProps) {
  const [selectedSubtaskId, setSelectedSubtaskId] = useState('');
  const [targetWorkerId, setTargetWorkerId] = useState('');
  const [instruction, setInstruction] = useState('');
  const [showFeedback, setShowFeedback] = useState(false);
  const inline = source !== 'reassign-panel';
  const subtask = inline ? subtasks[0] : subtasks.find(({ id }) => id === selectedSubtaskId);
  const targets = subtask ? workers.filter(({ id }) => id !== subtask.workerId) : [];
  const target = targets.find(({ id }) => id === targetWorkerId);
  const targetPlaceholder = !subtask ? '请先选择子任务' : targets.length === 0 ? '暂无其他可用 CLI' : '请选择目标 CLI';

  return (
    <form
      className={inline ? 'reassign-inline' : 'reassign-panel'}
      aria-label={inline ? `转派子任务 ${subtask?.id}` : '直接转派'}
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled || !subtask || !target) return;
        setShowFeedback(true);
        const sent = await onAction({
          type: 'reassign_subtask',
          subtaskId: subtask.id,
          targetWorkerId: target.id,
          instruction: instruction.trim() || undefined,
        }, source);
        if (sent) {
          setTargetWorkerId('');
          setInstruction('');
        }
      }}
    >
      {!inline && (
        <>
          <h3 className="content-label">直接转派</h3>
          <select
            aria-label="待转派子任务"
            value={subtask?.id ?? ''}
            disabled={disabled || subtasks.length === 0}
            onChange={(event) => {
              setSelectedSubtaskId(event.target.value);
              setTargetWorkerId('');
              setShowFeedback(false);
            }}
          >
            <option value="">{subtasks.length > 0 ? '请选择失败或挂起的子任务' : '暂无可转派子任务'}</option>
            {subtasks.map(({ id, title }) => <option key={id} value={id}>{id} · {title}</option>)}
          </select>
        </>
      )}
      <select
        aria-label={inline ? `子任务 ${subtask?.id} 的目标 CLI` : '目标 CLI'}
        value={target?.id ?? ''}
        disabled={disabled || targets.length === 0}
        onChange={(event) => {
          setTargetWorkerId(event.target.value);
          setShowFeedback(false);
        }}
      >
        <option value="">{targetPlaceholder}</option>
        {targets.map(({ id, name }) => <option key={id} value={id}>{name === id ? id : `${name} (${id})`}</option>)}
      </select>
      {!inline && (
        <textarea
          aria-label="交接说明（可选）"
          placeholder="交接说明（可选）"
          rows={2}
          value={instruction}
          disabled={disabled}
          onChange={(event) => setInstruction(event.target.value)}
        />
      )}
      <button className="btn primary compact" type="submit" disabled={disabled || !target}>
        {pending ? '转派中…' : inline ? '转派' : '立即转派并继续'}
      </button>
      {showFeedback && feedback && (
        <p className={`action-feedback ${feedback.sent ? 'success' : 'error'}`} role={feedback.sent ? 'status' : 'alert'}>
          {feedback.sent ? feedback.receipt?.detail ?? '已提交转派' : feedback.error}
        </p>
      )}
    </form>
  );
}

interface ConflictDecisionProps {
  taskId: string;
  conflict: ConflictInfo;
  workers: WorkerProfile[];
  canAct: boolean;
  onResolved: (taskId: string) => void;
}

function ConflictDecision({ taskId, conflict, workers, canAct, onResolved }: ConflictDecisionProps) {
  const [selectedWorkerId, setSelectedWorkerId] = useState('');
  const [pending, setPending] = useState<'resolve' | 'resume' | null>(null);
  const [error, setError] = useState('');
  const submittingRef = useRef(false);
  const writableWorkers = workers.filter(({ permission }) => permission === 'workspace-write');
  const workerId = writableWorkers.find(({ id }) => id === selectedWorkerId)?.id
    ?? writableWorkers.find(({ id }) => id === 'codex-main')?.id
    ?? writableWorkers[0]?.id
    ?? '';
  const disabled = !canAct || pending !== null;

  const runAction = async (action: 'resolve' | 'resume') => {
    if (disabled || submittingRef.current || (action === 'resolve' && !workerId)) return;
    submittingRef.current = true;
    setPending(action);
    setError('');
    try {
      if (action === 'resolve') {
        await resolveTaskConflict(taskId, workerId);
        onResolved(taskId);
      } else {
        await resumeTask(taskId);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : '提交合并冲突处理请求失败');
    } finally {
      submittingRef.current = false;
      setPending(null);
    }
  };

  return (
    <section className="conflict-card" aria-labelledby="conflict-title">
      <h3 id="conflict-title"><HubIcon name="branch" />检测到合并冲突</h3>
      <div>
        <p className="content-label">合并方向</p>
        <div className="conflict-branches">
          <code>{conflict.sourceBranch}</code>
          <span>→</span>
          <code>{conflict.targetBranch}</code>
        </div>
      </div>
      <div>
        <p id="conflict-files-label" className="content-label">冲突文件（{conflict.files.length}）</p>
        {conflict.files.length > 0 && (
          <ul className="conflict-files" aria-labelledby="conflict-files-label" tabIndex={0}>
            {conflict.files.map((file) => <li key={file}><code>{file}</code></li>)}
          </ul>
        )}
      </div>
      <form className="conflict-dispatch" onSubmit={(event) => {
        event.preventDefault();
        void runAction('resolve');
      }}>
        <label className="content-label" htmlFor="conflict-worker">解冲突 CLI</label>
        <select
          id="conflict-worker"
          value={workerId}
          disabled={disabled || !workerId}
          onChange={(event) => {
            setSelectedWorkerId(event.target.value);
            setError('');
          }}
        >
          {!workerId && <option value="">暂无具备写入权限的可用 CLI</option>}
          {writableWorkers.map(({ id, name }) => <option key={id} value={id}>{name === id ? id : `${name} (${id})`}</option>)}
        </select>
        <button className="btn primary" type="submit" disabled={disabled || !workerId}>
          <HubIcon name="terminal" />{pending === 'resolve' ? 'CLI 正在解冲突…' : '派 CLI 独立 Worktree 解冲突'}
        </button>
      </form>
      <details className="conflict-manual">
        <summary>我手动解决</summary>
        <div className="control-stack">
          <p>用 <code>git worktree list</code> 找到源分支所在的工作树。若源分支尚未检出，在干净的工作树中执行 <code>git switch &lt;源分支&gt;</code>。</p>
          <p>在源分支合入目标分支，编辑上述冲突文件后暂存并提交。把尖括号中的内容替换为实际分支名或文件路径。</p>
          <pre className="pre-box">{'git merge --no-ff -- <目标分支>\n# 编辑冲突文件后执行\ngit add -- <已解决的文件>\ngit merge --continue'}</pre>
          <p>提交后点击「↻ 恢复执行」，继续校验与合并。</p>
          <button className="btn" type="button" disabled={disabled} onClick={() => void runAction('resume')}>
            {pending === 'resume' ? '正在恢复…' : '↻ 恢复执行'}
          </button>
        </div>
      </details>
      {error && <p className="action-feedback error" role="alert">{error}</p>}
    </section>
  );
}

const chatViewKey = 'agent-hub.chat.active';

function initialView() {
  try {
    if (window.sessionStorage.getItem(chatViewKey) === '1') return 'chat';
  } catch {
    // 浏览器禁用存储时，从总看板进入。
  }
  return 'overview';
}

export default function App() {
  const [view, setView] = useState<'overview' | 'workbench' | 'usage' | 'chat'>(initialView);
  const [modelCatalog, setModelCatalog] = useState<CliModelCatalog | null>(null);
  const modelCatalogLoadedRef = useRef<Promise<CliModelCatalog> | null>(null);
  const [cliUsage, setCliUsage] = useState<CliUsageResponse | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState('');
  const usageRequest = useRef<AbortController | null>(null);
  const lastUsageRead = useRef(0);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [overviewRevision, setOverviewRevision] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [basePending, setBasePending] = useState(true);
  const [repos, setRepos] = useState<RepoRecord[]>([]);
  const [selectedRepoId, setSelectedRepoId] = useState<string>('');
  const [workers, setWorkers] = useState<WorkerProfile[]>([]);
  const [search, setSearch] = useState('');
  const q = search.trim();
  const searchTerm = useMemo(() => ({ q }), [q]);
  const [debouncedSearch, setDebouncedSearch] = useState(searchTerm);
  const searchReady = !q || debouncedSearch === searchTerm;
  const filter = useMemo(() => ({ repoId: selectedRepoId, q }), [selectedRepoId, q]);
  const [taskList, setTaskList] = useState<TaskList | null>(null);
  const [tasksRevision, setTasksRevision] = useState(0);
  const currentList = taskList?.filter === filter ? taskList : null;
  const tasks = currentList?.tasks ?? [];
  const tasksLoading = basePending || Boolean(selectedRepoId && !currentList);
  const [groupsConfig, setGroupsConfig] = useState<SiyuanGroupsResponse | null>(null);
  const [groupsError, setGroupsError] = useState('');
  const [groupMenu, setGroupMenu] = useState<GroupMenuState | null>(null);
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null | undefined>(undefined);
  const [movingTaskId, setMovingTaskId] = useState<string | null>(null);
  const [moveFeedback, setMoveFeedback] = useState<{ message: string; error?: boolean } | null>(null);
  const [batch, setBatch] = useState<BatchRun | null>(null);
  const [batchPending, setBatchPending] = useState(false);
  const [syncPanelOpen, setSyncPanelOpen] = useState(false);
  const [snapshotRevision, setSnapshotRevision] = useState(0);
  const [selectedTaskId, setSelectedTaskId] = useState<string>('');
  const [loadedDetail, setDetail] = useState<Omit<TaskDetail, 'logs'> | null>(null);
  const [taskActionPending, setTaskActionPending] = useState<'pause' | 'resume' | 'resumeAction' | 'reset' | 'delete' | null>(null);
  const [taskActionError, setTaskActionError] = useState('');
  const taskActionRequest = useRef<symbol | null>(null);
  const tasksRequest = useRef(0);
  const groupsRequest = useRef(0);
  const moving = useRef(false);
  const batching = useRef(false);
  const syncTriggerRef = useRef<HTMLButtonElement>(null);
  const syncPanelRef = useRef<HTMLDivElement>(null);
  const activeSelection = useRef<{ taskId: string } | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const detailInFlightTask = useRef<string | null>(null);
  const detailReloadQueued = useRef(false);
  const detailChain = useRef<Promise<void> | null>(null);
  const workerByLoggedSubtask = useRef(new Map<string, string>());
  const workTitleRef = useRef<HTMLHeadingElement>(null);
  const focusTaskDetail = useRef(false);
  const detail = loadedDetail && loadedDetail.task.id === selectedTaskId &&
    (!selectedRepoId || loadedDetail.task.repoId === selectedRepoId) ? loadedDetail : null;

  const [tab, setTab] = useState<'proposal' | 'logs' | 'diff'>('proposal');
  const [rawLogs, setRawLogs] = useState(false);
  const [taskLogs, setTaskLogs] = useState<TaskLogs | null>(null);
  const [logView, setLogView] = useState<LogViewState | null>(null);
  const logSelection = logView?.selection;
  const currentLogView = detail && logSelection?.taskId === detail.task.id &&
    logSelection.proposalVersion === detail.task.proposalVersion ? logView : null;
  const currentSelection = currentLogView?.selection;
  const logScope = currentSelection?.scope ?? 'all';
  const currentTaskLogs = taskLogs?.taskId === selectedTaskId ? taskLogs : null;
  const scopeAbort = useRef<AbortController | null>(null);
  const [rightTab, setRightTab] = useState<'control' | 'chat'>('control');
  const [selectedWorkerId, setSelectedWorkerId] = useState('');
  const chatWorkers = workers.filter((worker) => worker.status !== 'DISABLED');
  const chatWorkerId = chatWorkers.some((worker) => worker.id === selectedWorkerId)
    ? selectedWorkerId
    : chatWorkers.find((worker) => worker.status === 'AVAILABLE' && worker.permission === 'read-only')?.id
      ?? chatWorkers.find((worker) => worker.status === 'AVAILABLE')?.id
      ?? chatWorkers[0]?.id
      ?? '';
  const chatActive = view === 'workbench' && rightTab === 'chat';
  const {
    thread, busy, loadConversation, receiveMessage, receiveChatEvent, enqueueQuestion,
    sendDraft, editDraft, addFiles, removeFile, uploadFile, dispatchAction, resetSession,
  } = useTaskChat(selectedTaskId, chatActive, detail);
  const canAskSupervisor = Boolean(chatWorkerId) &&
    !(thread.sending || thread.pendingReceipt || thread.pendingAction !== null || thread.resettingSession);
  const availableWorkers = workers.filter(({ status }) => status === 'AVAILABLE');
  const interruptedActions = new Set(detail?.actionReceipts
    ?.filter((r) => r.status === 'interrupted' && r.subtaskId).map((r) => r.subtaskId));
  const reassignableSubtasks = detail?.subtasks.filter((item) => canReassignSubtask(item) || interruptedActions.has(item.id)) ?? [];
  const taskStatus = detail?.task.status;
  const canEditAssignments = taskStatus === 'PENDING_APPROVAL';
  const showPauseDiagnostics = taskStatus === 'PAUSED_ATTENTION' || taskStatus === 'PAUSED_QUOTA';
  const subtaskActionsBlocked = taskStatus === 'VERIFYING' || taskStatus === 'PLANNING';
  const canReassignFromPanel = !subtaskActionsBlocked && reassignableSubtasks.length > 0;
  const proposalRequest = useRef<symbol | null>(null);
  const [proposalPending, setProposalPending] = useState(false);
  const [requiresDetailRefresh, setRequiresDetailRefresh] = useState(false);
  const [proposalNotice, setProposalNotice] = useState('');
  const proposalLocked = proposalPending || requiresDetailRefresh;
  const [showNewModal, setShowNewModal] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const repoNames = useMemo(() => new Map(repos.map(({ id, name }) => [id, name])), [repos]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    try {
      if (view === 'chat') window.sessionStorage.setItem(chatViewKey, '1');
      else window.sessionStorage.removeItem(chatViewKey);
    } catch {
      // 浏览器禁用存储时，主视图仍可切换。
    }
  }, [view]);

  useLayoutEffect(() => {
    if (view !== 'workbench' || !focusTaskDetail.current) return;
    focusTaskDetail.current = false;
    workTitleRef.current?.focus();
  }, [view]);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {
      window.localStorage.setItem(themeKey, next);
    } catch {
      // 本地存储不可用时，当前页面仍可切换主题。
    }
  };

  const reportLoadError = useCallback((error: unknown) => {
    setLoadError(error instanceof Error ? error.message : '读取工作台失败');
  }, []);

  useEffect(() => {
    let active = true;
    // 严格模式重建订阅、WebSocket 重连时均复用首次挂载的目录请求。
    modelCatalogLoadedRef.current ??= fetchCliModels();
    void modelCatalogLoadedRef.current.then(
      (catalog) => { if (active) setModelCatalog(catalog); },
      (error: unknown) => { if (active) reportLoadError(error); },
    );
    return () => { active = false; };
  }, [reportLoadError]);

  const loadUsage = useCallback(async (force = false) => {
    if (usageRequest.current && !force) return;
    usageRequest.current?.abort();
    const request = new AbortController();
    usageRequest.current = request;
    setUsageLoading(true);
    setUsageError('');
    try {
      // 首次挂载的订阅若已销毁，无需发起配额探测。
      await Promise.resolve();
      if (request.signal.aborted) return;
      const response = await fetchCliUsage(force, request.signal);
      if (!request.signal.aborted) {
        setCliUsage(response);
        lastUsageRead.current = Date.now();
      }
    } catch (error) {
      if (!request.signal.aborted) setUsageError(error instanceof Error ? error.message : '读取 CLI 用量失败');
    } finally {
      if (usageRequest.current === request) {
        usageRequest.current = null;
        setUsageLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if ((view !== 'overview' && view !== 'usage') || Date.now() - lastUsageRead.current < 30_000) return;
    void loadUsage();
  }, [view, loadUsage]);

  useEffect(() => () => {
    usageRequest.current?.abort();
    usageRequest.current = null;
  }, []);

  const loadBase = useCallback(async () => {
    try {
      const [r, w] = await Promise.all([api<RepoRecord[]>('/api/repos'), api<WorkerProfile[]>('/api/workers')]);
      setRepos(r);
      setWorkers(w);
      setSelectedRepoId((current) => current || r[0]?.id || '');
    } finally {
      setBasePending(false);
    }
  }, []);

  const refreshTasks = useCallback(() => {
    tasksRequest.current++;
    setTasksRevision((revision) => revision + 1);
  }, []);

  const loadGroups = useCallback(async (saved = false) => {
    const request = ++groupsRequest.current;
    setGroupsError('');
    if (saved) setGroupsConfig(null);
    try {
      const config = await fetchSiyuanGroups();
      if (request === groupsRequest.current) setGroupsConfig(config);
    } catch (error) {
      if (request === groupsRequest.current) {
        setGroupsError(error instanceof Error ? error.message : '读取思源分组失败');
      }
    }
  }, []);

  const closeGroupMenu = useCallback(() => setGroupMenu(null), []);

  const closeSyncPanel = useCallback(() => {
    syncPanelRef.current?.hidePopover();
    syncTriggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!syncPanelOpen) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && syncPanelRef.current?.matches(':popover-open')) {
        event.preventDefault();
        closeSyncPanel();
      }
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [syncPanelOpen, closeSyncPanel]);

  const dismissBatchSummary = useCallback((completed: BatchRun) => {
    setBatch((current) => current === completed ? { ...completed, showSummary: false } : current);
  }, []);

  useEffect(() => {
    if (!batch?.showSummary) return;
    const timer = window.setTimeout(() => dismissBatchSummary(batch), 4000);
    return () => window.clearTimeout(timer);
  }, [batch, dismissBatchSummary]);

  const loadDetail = useCallback((taskId: string): Promise<void> => {
    const selection = activeSelection.current;
    if (selection?.taskId !== taskId) return Promise.resolve();
    // 同一任务已有读取在途时只登记一次补读并等待整条链完成，避免高频事件不断中止请求导致详情永远读不完。
    const inFlight = detailRequest.current;
    if (inFlight && !inFlight.signal.aborted && detailInFlightTask.current === taskId && detailChain.current) {
      detailReloadQueued.current = true;
      return detailChain.current;
    }
    detailRequest.current?.abort();
    const request = new AbortController();
    detailRequest.current = request;
    detailInFlightTask.current = taskId;
    const run = async () => {
      try {
        do {
          detailReloadQueued.current = false;
          try {
            const response = await api<TaskDetailResponse>(`/api/tasks/${encodeURIComponent(taskId)}`, { signal: request.signal });
            if (request.signal.aborted || activeSelection.current !== selection) return;
            const { task: { conflictInfo, ...task }, subtasks, logs, plannerRunning, pausing } = response;
            setRequiresDetailRefresh(false);
            setDetail({
              subtasks,
              actionReceipts: response.actionReceipts,
              deliveryPending: response.deliveryPending,
              verification: response.verification,
              plannerRunning,
              pausing,
              task: {
                ...task,
                conflictInfo: conflictInfo && {
                  sourceBranch: conflictInfo.sourceBranch,
                  targetBranch: conflictInfo.targetBranch,
                  files: conflictInfo.files ?? conflictInfo.conflictFiles ?? [],
                },
              },
            });
            setTaskLogs((current) => current?.taskId === taskId
              ? { taskId, entries: mergeLogEntries(logs, current.entries), error: '' }
              : current);
          } catch (error) {
            if (request.signal.aborted || activeSelection.current !== selection) return;
            const message = error instanceof Error ? error.message : '服务未返回任务详情';
            setTaskLogs((current) => current?.taskId === taskId ? { ...current, error: message } : current);
          }
        } while (detailReloadQueued.current && !request.signal.aborted && activeSelection.current === selection);
      } finally {
        if (detailRequest.current === request) {
          detailInFlightTask.current = null;
          detailChain.current = null;
        }
      }
    };
    const chain = run();
    detailChain.current = chain;
    return chain;
  }, []);
  const loadScopeLogs = useCallback(async (selection: LogSelection) => {
    const { taskId, scope } = selection;
    if (scope === 'all') return;
    scopeAbort.current?.abort();
    const request = new AbortController();
    scopeAbort.current = request;
    setLogView((current) => current?.selection === selection ? { ...current, loading: true, error: '' } : current);
    const query = scope === 'task'
      ? 'scope=task'
      : `scope=subtask&subtaskId=${encodeURIComponent(scope.slice('subtask:'.length))}`;
    try {
      const snapshot = await api<RunLogEntry[]>(
        `/api/tasks/${encodeURIComponent(taskId)}/logs?${query}`,
        { signal: request.signal }
      );
      if (request.signal.aborted) return;
      // 合并请求期间收到的日志，并确保响应仍属于当前选择。
      setLogView((current) => current?.selection === selection
        ? { ...current, entries: mergeLogEntries(snapshot, current.entries), loading: false }
        : current);
    } catch (error) {
      if (request.signal.aborted) return;
      const message = error instanceof Error ? error.message : '服务未返回日志';
      setLogView((current) => current?.selection === selection
        ? { ...current, loading: false, error: message }
        : current);
    }
  }, []);

  useEffect(() => {
    void loadBase().catch(reportLoadError);
  }, [loadBase, reportLoadError]);

  useEffect(() => {
    void loadGroups();
    return () => { groupsRequest.current++; };
  }, [loadGroups]);

  useEffect(() => {
    if (!searchTerm.q) return;
    const timer = window.setTimeout(() => setDebouncedSearch(searchTerm), searchDelay);
    return () => window.clearTimeout(timer);
  }, [searchTerm]);

  useLayoutEffect(() => {
    const request = ++tasksRequest.current;
    if (filter.repoId && searchReady) {
      void fetchTasks(filter).then((list) => {
        if (request !== tasksRequest.current) return;
        setTaskList({ filter, tasks: list });
        if (!filter.q) setSelectedTaskId((current) => current || list[0]?.id || '');
      }).catch((error: unknown) => {
        if (request !== tasksRequest.current) return;
        const message = error instanceof Error ? error.message : '读取任务列表失败';
        setTaskList((current) => ({ filter, tasks: current?.filter === filter ? current.tasks : [], error: message }));
      });
    }
    return () => { tasksRequest.current++; };
  }, [filter, searchReady, tasksRevision]);

  useLayoutEffect(() => {
    closeGroupMenu();
    setDraggedTaskId(null);
    setDropTarget(undefined);
  }, [filter, view, groupsConfig, closeGroupMenu]);

  useLayoutEffect(() => {
    activeSelection.current = { taskId: selectedTaskId };
    taskActionRequest.current = null;
    setTaskActionPending(null);
    setTaskActionError('');
    setProposalNotice('');
    setDetail(null);
    setTaskLogs(selectedTaskId ? { taskId: selectedTaskId, entries: [], error: '' } : null);
    if (selectedTaskId) void loadDetail(selectedTaskId);
    return () => {
      activeSelection.current = null;
      detailRequest.current?.abort();
    };
  }, [selectedTaskId, loadDetail]);

  useLayoutEffect(() => {
    setProposalPending(false);
    // 切换任务或方案版本后，旧请求不能操作新面板。
    return () => { proposalRequest.current = null; };
  }, [detail?.task.id, detail?.task.proposalVersion]);

  // 首次打开日志时取当前详情的默认范围，同一任务和方案版本保留已选范围。
  useLayoutEffect(() => {
    if (currentSelection) return;
    if (!detail || view !== 'workbench' || tab !== 'logs') {
      if (logSelection) setLogView(null);
      return;
    }
    const running = detail.subtasks.filter((subtask) => subtask.status === 'RUNNING');
    setLogView(createLogView(detail.task, running.length >= 2 ? `subtask:${running[0].id}` : 'all'));
  }, [currentSelection, detail, logSelection, tab, view]);

  useEffect(() => {
    if (!currentSelection || currentSelection.scope === 'all') return;
    void loadScopeLogs(currentSelection);
    return () => scopeAbort.current?.abort();
  }, [currentSelection, loadScopeLogs]);

  const refreshOverview = () => setOverviewRevision((revision) => revision + 1);

  const connection = useHubEvents((event) => {
    if (event.type === 'workers_updated' || event.type === 'task_updated'
      || (event.type === 'message' && event.payload.role === 'assistant')) {
      lastUsageRead.current = 0;
      if (view !== 'workbench') void loadUsage();
    }
    if (event.type === 'workers_updated') {
      setWorkers(event.payload);
      refreshOverview();
    } else if (event.type === 'task_updated') {
      refreshOverview();
      refreshTasks();
      if (event.payload?.taskId === selectedTaskId) {
        void loadDetail(selectedTaskId);
        setSnapshotRevision((revision) => revision + 1);
      }
    } else if (event.type === 'log' && event.payload) {
      const entry = event.payload;
      const { taskId, subtaskId, workerId } = entry;
      // 接力切换后会发子任务日志，按执行实例变化刷新总览。
      if (subtaskId && workerId && workerByLoggedSubtask.current.get(subtaskId) !== workerId) {
        workerByLoggedSubtask.current.set(subtaskId, workerId);
        refreshOverview();
      }
      if (taskId === selectedTaskId) {
        setTaskLogs((current) => current?.taskId === taskId
          ? { ...current, entries: mergeLogEntries(current.entries, [entry]) }
          : current);
        setLogView((current) => {
          const selection = current?.selection;
          if (!selection || selection.taskId !== taskId || selection.scope === 'all' || !logMatchesScope(entry, selection.scope)) {
            return current;
          }
          return { ...current, entries: mergeLogEntries(current.entries, [entry]) };
        });
      }
    } else if (event.type === 'message' && event.payload?.taskId) {
      receiveMessage(event.payload);
    } else if ((event.type === 'chatState' || event.type === 'chatDelta') && event.payload?.taskId) {
      receiveChatEvent(event);
    }
  }, (reconnected) => {
    refreshOverview();
    if (reconnected) {
      void loadBase().catch(reportLoadError);
      void loadGroups();
      refreshTasks();
      setSnapshotRevision((revision) => revision + 1);
    }
    if (selectedTaskId) {
      void loadConversation(selectedTaskId, true);
      void loadDetail(selectedTaskId);
      if (currentSelection) void loadScopeLogs(currentSelection);
    }
  });

  const askSupervisor = (subtask?: SubtaskRecord) => {
    if (!detail || !canAskSupervisor) return;
    setRightTab('chat');
    const subject = subtask
      ? `子任务 ${subtask.id}「${subtask.title}」出现的问题`
      : `任务 ${detail.task.id} 进入 ${detail.task.status} 状态`;
    void enqueueQuestion(`请分析${subject}的原因，说明日志依据并给出处理建议。`, chatWorkerId, subtask?.id);
  };

  const handleSupervisorAction: typeof dispatchAction = async (action, source) => {
    const sent = await dispatchAction(action, source);
    if (sent && action.type === 'reassign_subtask') {
      refreshOverview();
      if (activeSelection.current?.taskId === selectedTaskId) {
        void loadDetail(selectedTaskId).catch(reportLoadError);
        refreshTasks();
      }
    }
    return sent;
  };

  const selectCreatedTask = (task: TaskRecord) => {
    setShowNewModal(false);
    setSelectedTaskId(task.id);
    setTab('proposal');
    setView('workbench');
    refreshTasks();
  };

  const changeProposal = async (change: ProposalChange) => {
    if (!detail || proposalRequest.current || proposalLocked) return false;
    const { task } = detail;
    const pausedEdit = change.type === 'configure' && canConfigurePaused(task.status,
      detail.subtasks.find((subtask) => subtask.id === change.subtaskId)?.status);
    if (!canEditAssignments && !pausedEdit) return false;
    const selection = activeSelection.current;
    const request = Symbol();
    proposalRequest.current = request;
    setProposalPending(true);
    setProposalNotice('');
    try {
      if (pausedEdit && change.type === 'configure') {
        await updateSubtaskModelConfig(change.subtaskId, { model: change.model, reasoningEffort: change.reasoningEffort });
      } else {
        await submitProposalChange(task, change);
      }
      if (proposalRequest.current !== request) return false;
      if (change.type === 'approve') setTab('logs');
      setRequiresDetailRefresh(true);
      await loadDetail(task.id);
      return proposalRequest.current === request;
    } catch (error) {
      if (activeSelection.current !== selection) return false;
      if (error instanceof ApiError && error.status === 409) {
        setProposalNotice(error.message + '。请核对最新详情并重新确认。');
        setRequiresDetailRefresh(true);
        await loadDetail(task.id);
      } else if (proposalRequest.current === request) {
        setProposalNotice(error instanceof Error ? error.message : '提交方案变更失败');
      }
      return false;
    } finally {
      if (proposalRequest.current === request) {
        proposalRequest.current = null;
        setProposalPending(false);
      }
    }
  };

  const runTaskAction = async (
    action: 'pause' | 'resume' | 'resumeAction' | 'reset' | 'delete',
    taskId: string,
    execute: () => Promise<void>,
  ) => {
    if (taskActionRequest.current) return;
    const selection = activeSelection.current;
    const request = Symbol();
    taskActionRequest.current = request;
    setTaskActionPending(action);
    setTaskActionError('');
    try {
      await execute();
    } catch (error) {
      if (activeSelection.current === selection && taskActionRequest.current === request) {
        setTaskActionError(error instanceof Error ? error.message : `任务 ${taskId} 操作失败`);
      }
    } finally {
      if (taskActionRequest.current === request) {
        taskActionRequest.current = null;
        setTaskActionPending(null);
      }
    }
  };

  const showConflictLogs = (taskId: string) => {
    if (activeSelection.current?.taskId !== taskId || detail?.task.id !== taskId) return;
    setLogView(createLogView(detail.task, 'task'));
    setTab('logs');
    void loadDetail(taskId).catch(reportLoadError);
  };

  const resetWorker = async (id: string) => {
    await api(`/api/workers/${encodeURIComponent(id)}/reset`, { method: 'POST', body: '{}' });
  };

  const selectRepo = (id: string) => {
    if (id === selectedRepoId) return;
    tasksRequest.current++;
    setSelectedRepoId(id);
    setSelectedTaskId('');
  };

  const addRepoToList = (repo: RepoRecord) => {
    setRepos((current) => [...current.filter((item) => item.id !== repo.id), repo]);
    if (!selectedRepoId) selectRepo(repo.id);
  };

  const updateWorkerList = (worker: WorkerProfile) => {
    setWorkers((current) => current.some((item) => item.id === worker.id)
      ? current.map((item) => item.id === worker.id ? worker : item)
      : [...current, worker]);
    refreshOverview();
  };

  const openTask = (taskId: string, repoId: string) => {
    if (repoId !== selectedRepoId) selectRepo(repoId);
    setSelectedTaskId(taskId);
    setTab('proposal');
    setRightTab('control');
    focusTaskDetail.current = true;
    setView('workbench');
  };

  const groups = groupsConfig?.groups ?? [];
  const byGroup = new Map(groups.map(({ id }) => [id, [] as TaskRecord[]]));
  const ungrouped: TaskRecord[] = [];
  const unavailable: TaskRecord[] = [];
  for (const task of tasks) {
    const groupTasks = task.siyuanNotebookId && task.siyuanBaseUrl === groupsConfig?.baseUrl
      ? byGroup.get(task.siyuanNotebookId)
      : undefined;
    if (groupTasks) groupTasks.push(task);
    else if (!task.siyuanNotebookId) ungrouped.push(task);
    else unavailable.push(task);
  }
  const sections = [
    ...groups.map((group) => ({ id: group.id, name: groupName(group, groups), tasks: byGroup.get(group.id) ?? [] })),
    { id: null, name: '未分组', tasks: ungrouped },
    ...(unavailable.length ? [{ id: undefined, name: groupsConfig ? '分组不可用' : '分组待确认', tasks: unavailable }] : []),
  ];
  const menuTask = tasks.find((task) => task.id === groupMenu?.taskId);
  const draggedTask = tasks.find((task) => task.id === draggedTaskId);
  const canMove = Boolean(groupsConfig && !movingTaskId && !batchPending);
  const canMoveTo = (task: TaskRecord, notebookId: string | null) => (
    notebookId !== task.siyuanNotebookId || (notebookId !== null && task.siyuanBaseUrl !== groupsConfig?.baseUrl)
  );

  const moveTask = async (task: TaskRecord, notebookId: string | null) => {
    if (!groupsConfig || moving.current || batching.current || !canMoveTo(task, notebookId)) return;
    moving.current = true;
    setMovingTaskId(task.id);
    setMoveFeedback(null);
    try {
      const updated = await updateTaskSiyuanGroup(task.id, notebookId);
      setTaskList((current) => current && {
        ...current,
        tasks: current.tasks.map((item) => item.id === updated.id ? {
          ...item,
          siyuanNotebookId: updated.siyuanNotebookId,
          siyuanBaseUrl: updated.siyuanBaseUrl,
        } : item),
      });
      setMoveFeedback({ message: `已更新「${updated.title}」的思源分组` });
      refreshTasks();
      refreshOverview();
      if (activeSelection.current?.taskId === updated.id) {
        void loadDetail(updated.id).catch(reportLoadError);
        setSnapshotRevision((revision) => revision + 1);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '请稍后重试';
      setMoveFeedback({ message: `移动「${task.title}」失败，任务仍在原分组。 ${message}`, error: true });
    } finally {
      moving.current = false;
      setMovingTaskId(null);
    }
  };

  const repoName = repoNames.get(selectedRepoId) ?? selectedRepoId;
  const matchedIds = new Set(tasks.map((task) => task.id));
  const batchMatchesFilter = batch?.filter.repoId === filter.repoId && batch.filter.q === filter.q;
  const failedResults = batch?.results.filter((result) => result.status === 'failed') ?? [];
  const skippedCount = batch?.results.filter(({ status }) => status === 'skipped').length ?? 0;
  const successCount = (batch?.results.length ?? 0) - skippedCount - failedResults.length;
  const batchTotals = `成功 ${successCount} · 跳过 ${skippedCount}`;
  const retryIds = batchMatchesFilter
    ? failedResults.filter(({ taskId }) => matchedIds.has(taskId)).map(({ taskId }) => taskId)
    : [];
  const conflictRetryIds = retryIds.filter((taskId) => {
    const result = failedResults.find((item) => item.taskId === taskId);
    if (result?.conflictType) return result.conflictType === 'bodyMismatch';
    return result?.conflict === true || Boolean(result?.message?.includes('请先核对'));
  });
  const canBatch = Boolean(repoName && currentList && !currentList.error && tasks.length && !movingTaskId && !batchPending);

  const runBatch = async (run: BatchRun, ids: string[], options?: { force?: boolean }) => {
    if (!canBatch || batching.current || moving.current || ids.length === 0) return;
    batching.current = true;
    closeGroupMenu();
    setBatchPending(true);
    const pendingIds = new Set(ids);
    const results = new Map(run.results.filter(({ taskId }) => !pendingIds.has(taskId)).map((result) => [result.taskId, result]));
    const report = (finished = false) => {
      const ordered = run.taskIds.flatMap((taskId) => {
        const result = results.get(taskId);
        return result ? [result] : [];
      });
      setBatch({ ...run, results: ordered, showSummary: finished && ordered.every(({ status }) => status !== 'failed') });
    };
    report();
    try {
      for (let index = 0; index < ids.length; index += batchLimit) {
        const taskIds = ids.slice(index, index + batchLimit);
        try {
          const response = await batchSyncSiyuan({ repoId: run.filter.repoId, direction: run.direction, taskIds, force: options?.force });
          const returned = new Map(response.results.map((result) => [result.taskId, result]));
          for (const taskId of taskIds) {
            results.set(taskId, returned.get(taskId) ?? { taskId, status: 'failed', message: '服务未返回该任务的同步结果' });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : '批量同步请求失败';
          for (const taskId of taskIds) results.set(taskId, { taskId, status: 'failed', message });
        }
        report(index + batchLimit >= ids.length);
      }
    } finally {
      batching.current = false;
      setBatchPending(false);
      refreshTasks();
      refreshOverview();
      if (activeSelection.current && pendingIds.has(activeSelection.current.taskId)) setSnapshotRevision((revision) => revision + 1);
    }
  };

  const startBatch = (direction: SiyuanBatchDirection) => {
    const taskIds = [...matchedIds];
    closeSyncPanel();
    void runBatch({ filter, repoName, direction, taskIds, results: [] }, taskIds);
  };

  const visibleLogs = (logScope === 'all' ? currentTaskLogs?.entries : currentLogView?.entries) ?? [];
  const logError = logScope === 'all' ? currentTaskLogs?.error : currentLogView?.error;
  const retryLogs = () => {
    if (currentSelection && currentSelection.scope !== 'all') {
      void loadScopeLogs(currentSelection);
    } else if (selectedTaskId) {
      void loadDetail(selectedTaskId);
    }
  };

  return (
    <div className="layout">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark"><HubIcon name="mark" size={21} /></span>
          <span>Agent Hub</span>
        </div>

        <nav className="view-switch" aria-label="主视图">
          <button type="button" aria-pressed={view === 'overview'} onClick={() => setView('overview')}>
            <HubIcon name="board" />总看板
          </button>
          <button type="button" aria-pressed={view === 'workbench'} onClick={() => setView('workbench')}>
            <HubIcon name="workbench" />任务工作台
          </button>
          <button type="button" aria-pressed={view === 'usage'} onClick={() => setView('usage')}>
            <HubIcon name="usage" />模型用量
          </button>
          <button type="button" aria-pressed={view === 'chat'} onClick={() => setView('chat')}>
            <HubIcon name="chat" />聊天窗口
          </button>
        </nav>

        <div className="workers-bar" aria-label="CLI 实例快捷操作" role="group">
          {workers.map((w) => (
            <button
              key={w.id}
              type="button"
              className="worker-pill"
              title={`${w.name} [${w.engine}] 状态：${w.status}${w.lastError ? ` · ${w.lastError}` : ''}（点击重置为可用）`}
              onClick={() => void resetWorker(w.id).catch(reportLoadError)}
            >
              <span className={`dot ${w.status}`} aria-hidden="true" />
              <span>{w.id}</span>
            </button>
          ))}
        </div>
        <div className="topbar-actions">
          <button className="btn icon-button" type="button" onClick={toggleTheme}
            title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}>
            <HubIcon name={theme === 'dark' ? 'sun' : 'moon'} size={17} />
          </button>
          <button className="btn" type="button" aria-haspopup="dialog" onClick={() => setShowSettings(true)}>
            <HubIcon name="settings" /><span>设置</span>
          </button>
          <button className="btn primary" type="button" aria-haspopup="dialog" onClick={() => setShowNewModal(true)}>
            <HubIcon name="plus" /><span>新建需求</span>
          </button>
        </div>
      </header>

      {view === 'overview' && (
        <MissionBoard revision={overviewRevision} connection={connection} repoNames={repoNames} onSelectTask={openTask} usage={cliUsage} />
      )}
      {view === 'usage' && (
        <UsagePanel workers={workers} usage={cliUsage} loading={usageLoading} error={usageError} onRefresh={loadUsage} />
      )}
      <StandaloneChat active={view === 'chat'} workers={workers} catalog={modelCatalog} />

      <main className="main workbench" hidden={view !== 'workbench'} aria-label="任务工作台">
        <section className="pane task-pane" aria-labelledby="task-list-title">
          <div className="pane-header">
            <h2 id="task-list-title">任务列表</h2>
            <button ref={syncTriggerRef} type="button" className="btn compact task-sync-trigger" popoverTarget="task-sync-panel"
              aria-haspopup="dialog" aria-expanded={syncPanelOpen} aria-controls="task-sync-panel">
              <span>{batchPending ? '正在同步' : '同步'} <span aria-hidden="true">▾</span></span>
              {!batchPending && failedResults.length > 0 && <span className="task-sync-failed">失败 {failedResults.length}</span>}
            </button>
            <div ref={syncPanelRef} id="task-sync-panel" className="task-sync-panel" role="dialog" tabIndex={-1} aria-labelledby="task-sync-title"
              popover="auto" onToggle={(event) => setSyncPanelOpen(event.newState === 'open')}>
              <div className="task-sync-heading">
                <h3 id="task-sync-title">同步任务</h3>
                <button type="button" className="btn compact" popoverTarget="task-sync-panel" popoverTargetAction="hide"
                  aria-label="关闭同步面板">关闭</button>
              </div>
              <div className="task-sync-scope">
                <strong>当前仓库 · {repoName || '未选择仓库'}</strong>
                <p>{batchScope(q)} · {currentList?.error ? '读取失败' : tasksLoading ? '读取中' : `${tasks.length} 个任务`}</p>
              </div>
              <div className="task-sync-actions">
                <button type="button" className="btn" disabled={!canBatch} onClick={() => startBatch('push')}>{batchLabels.push}</button>
                <button type="button" className="btn" disabled={!canBatch} onClick={() => startBatch('pull')}>{batchLabels.pull}</button>
              </div>
              {batch && (
                <section className="task-sync-report" aria-label="最近批次">
                  <h4>最近批次 · {batchLabels[batch.direction]}</h4>
                  <p>仓库 · {batch.repoName}</p>
                  <p>{batchScope(batch.filter.q)} · 共 {batch.taskIds.length} 个任务</p>
                  <p role="status">{batchPending ? `已完成 ${batch.results.length} / ${batch.taskIds.length}`
                    : `${batchTotals} · 失败 ${failedResults.length}`}</p>
                  {!batchPending && failedResults.length > 0 && (
                    <>
                      <ul aria-label="失败原因">
                        {failedResults.map(({ taskId, message }) => <li key={taskId}>{taskId} · {message || '同步失败'}</li>)}
                      </ul>
                      <button type="button" className="btn compact" disabled={!canBatch || retryIds.length === 0}
                        onClick={() => {
                          syncPanelRef.current?.focus();
                          void runBatch(batch, retryIds);
                        }}>重试当前命中的失败项（{retryIds.length}）</button>
                      {batch.direction === 'push' && conflictRetryIds.length > 0 && (
                        <button type="button" className="btn compact" disabled={!canBatch}
                          onClick={() => {
                            if (!window.confirm(`将用当前本地任务内容覆盖 ${conflictRetryIds.length} 个思源远端文档，该操作不可撤销，是否继续？`)) return;
                            syncPanelRef.current?.focus();
                            void runBatch(batch, conflictRetryIds, { force: true });
                          }}>强制覆盖推送冲突项（{conflictRetryIds.length}）</button>
                      )}
                    </>
                  )}
                </section>
              )}
            </div>
            {batch?.showSummary && (
              <div className="task-sync-summary">
                <span role="status">{batchLabels[batch.direction]} · {batchTotals}</span>
                <button type="button" className="btn compact" aria-label="关闭同步摘要"
                  onClick={() => dismissBatchSummary(batch)}>关闭</button>
              </div>
            )}
          </div>
          <div className="repo-filter">
            <HubIcon name="branch" />
            <select aria-label="当前仓库" value={selectedRepoId} onChange={(e) => selectRepo(e.target.value)}>
              {repos.length === 0 && <option value="">暂无受管仓库</option>}
              {repos.map((repo) => (
                <option key={repo.id} value={repo.id}>{repo.name} ({repo.defaultBranch})</option>
              ))}
            </select>
          </div>
          <div className="task-list-tools">
            <input type="search" aria-label="搜索任务" placeholder="搜索任务名称或内容"
              value={search} onChange={(event) => {
                if (event.target.value.trim() !== q) tasksRequest.current++;
                setSearch(event.target.value);
              }}
            />
          </div>
          <div className="pane-body">
            {loadError && <div className="action-feedback error" role="alert">{loadError}</div>}
            {groupsError && (
              <div className="task-list-feedback">
                <div className="action-feedback error" role="alert">读取思源分组失败。{groupsError}</div>
                <button type="button" className="btn" onClick={() => void loadGroups()}>重试读取分组</button>
              </div>
            )}
            {movingTaskId && <div className="task-list-feedback action-feedback" role="status">正在移动任务 {movingTaskId}…</div>}
            {moveFeedback && (
              <div className={`task-list-feedback action-feedback ${moveFeedback.error ? 'error' : 'success'}`}
                role={moveFeedback.error ? 'alert' : 'status'}
              >{moveFeedback.message}</div>
            )}
            {currentList?.error && (
              <div className="task-list-feedback">
                <div className="action-feedback error" role="alert">{currentList.error}</div>
                <button type="button" className="btn" onClick={refreshTasks}>重试查询任务</button>
              </div>
            )}
            {tasksLoading && <div className="pane-empty" role="status">正在读取任务…</div>}
            {!tasksLoading && !loadError && !currentList?.error && tasks.length === 0 && (
              <div className="pane-empty" role="status">
                {q ? '没有匹配的任务。' : '暂无任务，可通过「新建需求」添加。'}
              </div>
            )}
            {q && currentList && !currentList.error && !tasksLoading && tasks.length > 0 && (
              <p className="task-search-count" role="status">找到 {tasks.length} 个任务</p>
            )}
            {!tasksLoading && selectedRepoId && sections.map(({ id, name, tasks: groupTasks }) => {
              const acceptsDrop = canMove && id !== undefined && draggedTask && canMoveTo(draggedTask, id);
              return (
                <section key={id ?? name} aria-label={name} className="task-group"
                  data-drop-ready={acceptsDrop ? 'true' : undefined}
                  data-drop-target={acceptsDrop && dropTarget === id ? 'true' : undefined}
                  onDragOver={(event) => {
                    if (!acceptsDrop || id === undefined) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    if (dropTarget !== id) setDropTarget(id);
                  }}
                  onDragLeave={(event) => {
                    if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
                      setDropTarget((current) => current === id ? undefined : current);
                    }
                  }}
                  onDrop={(event) => {
                    if (!acceptsDrop || !draggedTask || id === undefined) return;
                    event.preventDefault();
                    setDraggedTaskId(null);
                    setDropTarget(undefined);
                    void moveTask(draggedTask, id);
                  }}
                >
                  <h3>{name}<span className="quiet-count">{groupTasks.length}</span></h3>
                  {groupTasks.map((task) => (
                    <button key={task.id} type="button" className="task-card"
                      aria-current={task.id === selectedTaskId ? 'true' : undefined}
                      aria-haspopup={canMove ? 'menu' : undefined}
                      aria-expanded={canMove ? groupMenu?.taskId === task.id : undefined}
                      aria-keyshortcuts={canMove ? 'Shift+F10' : undefined}
                      aria-busy={movingTaskId === task.id || undefined}
                      draggable={canMove}
                      onClick={() => setSelectedTaskId(task.id)}
                      onContextMenu={(event) => {
                        if (!canMove) return;
                        event.preventDefault();
                        setGroupMenu({ taskId: task.id, anchor: event.currentTarget, x: event.clientX, y: event.clientY });
                      }}
                      onKeyDown={(event) => {
                        if (!canMove || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
                        event.preventDefault();
                        const rect = event.currentTarget.getBoundingClientRect();
                        setGroupMenu({ taskId: task.id, anchor: event.currentTarget, x: rect.left, y: rect.bottom });
                      }}
                      onDragStart={(event) => {
                        if (!canMove) {
                          event.preventDefault();
                          return;
                        }
                        closeGroupMenu();
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('text/plain', task.id);
                        setDraggedTaskId(task.id);
                      }}
                      onDragEnd={() => {
                        setDraggedTaskId(null);
                        setDropTarget(undefined);
                      }}
                    >
                      <span className="task-card-meta">
                        <span className="record-id">{task.id}</span>
                        <span className={`badge ${task.status}`}>{task.status}</span>
                      </span>
                      <strong>{task.title}</strong>
                    </button>
                  ))}
                  {groupTasks.length === 0 && <div className="task-group-empty">{id ? '组内暂无任务' : '暂无未分组任务'}</div>}
                </section>
              );
            })}
          </div>
        </section>
        {canMove && groupMenu && menuTask && groupsConfig && (
          <TaskGroupMenu menu={groupMenu} task={menuTask} config={groupsConfig}
            onClose={closeGroupMenu} onMove={(id) => void moveTask(menuTask, id)}
          />
        )}

        <section className="pane detail-pane" aria-labelledby="work-title">
          <div className="pane-header work-header">
            <h2 id="work-title" ref={workTitleRef} tabIndex={-1}>
              {detail ? `${detail.task.id} · ${detail.task.title}` : '任务详情'}
            </h2>
            <div className="tabs work-actions" role="group" aria-label="详情视图">
              <button className="tab" type="button" aria-pressed={tab === 'proposal'} onClick={() => setTab('proposal')}>
                方案与分工
              </button>
              <button className="tab" type="button" aria-pressed={tab === 'logs'} onClick={() => setTab('logs')}>
                实时日志 ({visibleLogs.length})
              </button>
              <button className="tab" type="button" aria-pressed={tab === 'diff'} onClick={() => setTab('diff')}>
                Diff 与验收
              </button>
              {detail && tab === 'logs' && (
                <label className="log-scope">
                  范围
                  <select
                    aria-label="日志范围"
                    value={logScope}
                    onChange={(event) => {
                      const scope = event.target.value as LogScope;
                      setLogView(createLogView(detail.task, scope));
                      if (scope === 'all') void loadDetail(detail.task.id);
                    }}
                  >
                    <option value="all">全部</option>
                    <option value="task">任务级</option>
                    {detail.subtasks.map((st) => (
                      <option key={st.id} value={`subtask:${st.id}`}>
                        {st.id} · {st.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {detail && tab === 'logs' && (
                <label className="log-toggle">
                  <input type="checkbox" checked={rawLogs} onChange={(event) => setRawLogs(event.target.checked)} />
                  原始 JSON
                </label>
              )}
              {detail && (detail.task.status === 'RUNNING' || detail.task.status === 'VERIFYING') && (
                <button
                  className="btn compact"
                  type="button"
                  disabled={taskActionPending !== null || detail.pausing}
                  onClick={() => void runTaskAction('pause', detail.task.id, async () => {
                    await pauseTask(detail.task.id);
                    await loadDetail(detail.task.id);
                    refreshTasks();
                  })}
                >
                  <HubIcon name="pause" />
                  {taskActionPending === 'pause' || detail.pausing ? '正在暂停…' : '暂停'}
                </button>
              )}
              {detail && detail.task.status === 'PAUSED' && (
                <button
                  className="btn compact"
                  type="button"
                  disabled={taskActionPending !== null}
                  onClick={() => void runTaskAction('resume', detail.task.id, async () => {
                    await resumeTask(detail.task.id);
                    await loadDetail(detail.task.id);
                    refreshTasks();
                  })}
                >
                  <HubIcon name="play" />
                  {taskActionPending === 'resume' ? '正在继续…' : '继续'}
                </button>
              )}
            </div>
          </div>

          <div className="pane-body">
            {detail && proposalNotice && (
              <div className="action-feedback error" role="alert">{proposalNotice}</div>
            )}
            {!selectedTaskId && <div className="pane-empty">选择一个任务查看详情。</div>}
            {selectedTaskId && tab !== 'logs' && currentTaskLogs?.error && (
              <div className="action-feedback error log-scope-error" role="alert">
                <span>读取任务详情失败：{currentTaskLogs.error}</span>
                <button className="btn compact" type="button" onClick={() => void loadDetail(selectedTaskId)}>重试</button>
              </div>
            )}
            {selectedTaskId && !detail && tab !== 'logs' && !currentTaskLogs?.error && (
              <div className="pane-empty">正在读取任务详情…</div>
            )}

            {detail && (
              <div className="proposal-content" hidden={tab !== 'proposal'}>
                <div>
                  <h3 className="content-label">原始需求</h3>
                  <div className="pre-box">{detail.task.requirement || '(无详细描述)'}</div>
                  <TaskAttachments key={detail.task.id} taskId={detail.task.id}
                    locked={detail.task.approvedProposalVersion != null ||
                      ['PLANNING', 'PENDING_APPROVAL'].includes(detail.task.status)} />
                </div>

                <div>
                  <h3 className="content-label">
                    技术方案 {detail.task.proposalVersion > 0 ? `(v${detail.task.proposalVersion})` : '（待架构师提交）'}
                  </h3>
                  <div className="pre-box">
                    {detail.task.proposalMarkdown || '等待提交方案，可在右侧调用本地 CLI 出方案。'}
                  </div>
                  <SiyuanSync key={detail.task.id} taskId={detail.task.id} revision={snapshotRevision} batchPending={batchPending} />
                </div>

                <div>
                  <h3 className="content-label">子任务 DAG 分工 ({detail.subtasks.length})</h3>
                  {detail.subtasks.map((st) => {
                    const canReassign = canReassignSubtask(st) || interruptedActions.has(st.id);
                    const source = `reassign-card:${st.id}` as const;
                    return (
                      <div key={st.id} className="subtask-row">
                        <div className="subtask-heading">
                          <strong>
                            [Wave {st.wave}] {st.id} · {st.title}
                          </strong>
                          <div className="subtask-controls">
                            {(canEditAssignments || !st.reassignedFrom) && (
                              <select
                                aria-label={`子任务 ${st.id} 的执行实例`}
                                value={st.workerId}
                                disabled={!canEditAssignments || proposalLocked}
                                onChange={(event) => void changeProposal({
                                  type: 'assign', subtaskId: st.id, workerId: event.currentTarget.value,
                                })}
                              >
                                {workers.map((w) => (
                                  <option key={w.id} value={w.id}>
                                    {w.id}
                                  </option>
                                ))}
                              </select>
                            )}
                            <WorkerAssignment {...st} />
                            {st.status === 'DONE' && st.verdict && st.verdict !== 'PASS'
                              ? <span className="badge FAILED">候选未通过</span>
                              : <span className={`badge ${st.status}`}>{st.status}</span>}
                            {st.sessionId && (
                              <span className="badge" title={st.sessionId}>Session&nbsp;<code>{st.sessionId.slice(0, 10)}</code></span>
                            )}
                          </div>
                        </div>
                        <SubtaskModelBar
                          key={JSON.stringify([detail.task.proposalVersion, detail.task.status, st.status, st.workerId, st.model, st.reasoningEffort])}
                          subtask={st} worker={workers.find((worker) => worker.id === st.workerId)} catalog={modelCatalog}
                          editable={canEditAssignments || canConfigurePaused(detail.task.status, st.status)} locked={proposalLocked}
                          onSave={(config) => void changeProposal({ type: 'configure', subtaskId: st.id, ...config })}
                        />
                        {st.kind && <div className="subtask-paths">
                          {{ implement: '开发', review: '只读审查', verify: '只读验证' }[st.kind]}
                          {st.acceptance && ' · ' + st.acceptance}
                        </div>}
                        {Boolean(st.requiredPaths?.length) && (
                          <div className="subtask-paths">必改文件 {st.requiredPaths?.join('、')}</div>
                        )}
                        {st.verdict && (
                          <div className={st.verdict === 'PASS' ? 'subtask-paths' : 'subtask-error'}>
                            审查结论 {st.verdict} · <code title={st.checkedTree ?? ''}>{st.checkedTree?.slice(0, 12)}</code>
                            {st.reviewSummary && ' · ' + st.reviewSummary}
                          </div>
                        )}
                        {st.ownedPaths.length > 0 && (
                          <div className="subtask-paths">
                            允许路径: {st.ownedPaths.join(', ')}
                          </div>
                        )}
                        {st.errorMessage && <p className="subtask-error">{st.errorMessage}</p>}
                        {(st.errorMessage || canReassign) && (
                          <div className="subtask-actions">
                            <button className="btn compact" type="button" disabled={!canAskSupervisor} onClick={() => askSupervisor(st)}>
                              问主控原因
                            </button>
                            {canReassign && (
                              <ReassignControls
                                key={st.executionId ?? detail.task.proposalVersion}
                                subtasks={[st]}
                                workers={availableWorkers}
                                source={source}
                                disabled={busy || subtaskActionsBlocked}
                                pending={thread.pendingAction === source}
                                feedback={thread.actionFeedback[source]}
                                onAction={handleSupervisorAction}
                              />
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {selectedTaskId && tab === 'logs' && (
              <div className="log-view">
                {logError && (
                  <div className="action-feedback error log-scope-error" role="alert">
                    <span>读取当前范围日志失败：{logError}</span>
                    <button className="btn compact" type="button" onClick={retryLogs}>重试</button>
                  </div>
                )}
                {visibleLogs.length === 0 && !logError && (currentLogView?.loading || !detail) ? (
                  <div className="pane-empty">正在读取当前范围的日志…</div>
                ) : (visibleLogs.length > 0 || !logError) && (
                  <RunLogs logs={visibleLogs} raw={rawLogs} />
                )}
              </div>
            )}

            {detail && tab === 'diff' && (
              <div className="detail-stack">
                {detail.task.summaryReport && (
                  <div>
                    <h3 className="content-label">{detail.task.status === 'DONE' ? '自动验收报告' : '执行状态与处理建议'}</h3>
                    {detail.task.status === 'DONE' && detail.task.approvalSnapshot === null &&
                      <p className="attachment-hint">此任务属于旧流程，缺少新版验收证据。</p>}
                    <div className="pre-box">{detail.task.summaryReport}</div>
                  </div>
                )}
                {detail.verification && (
                  <div>
                    <h3 className="content-label">最近一次命令验证 · {new Date(detail.verification.createdAt).toLocaleString()}</h3>
                    <div className="pre-box">{[
                      detail.verification.verifyCommand,
                      '候选提交 ' + detail.verification.candidateSha,
                      '文件树 ' + detail.verification.tree,
                      ({ passed: '通过', failed: '失败', aborted: '已中断' })[detail.verification.result] +
                        ' · 退出码 ' + (detail.verification.exitCode ?? '未取得'),
                      detail.verification.summary,
                    ].filter(Boolean).join('\n')}</div>
                  </div>
                )}
                {detail.subtasks.map((st) => (
                  <div key={st.id}>
                    <h3 className="content-label">
                      {st.id} ({st.workerId}) {st.kind && st.kind !== 'implement' ? '只读验收' : 'Diff'}
                    </h3>
                    <div className="pre-box">{st.kind && st.kind !== 'implement'
                      ? [st.verdict || '尚无结构化结论', st.checkedTree, st.reviewSummary || st.lastOutput || st.errorMessage]
                        .filter(Boolean).join('\n')
                      : st.diffText || '(暂无代码 Diff)'}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* 右栏审批与监工对话 */}
        <section className="pane control-pane" aria-label="审批与监工对话">
          <div className="pane-header">
            <div className="tabs" role="group" aria-label="任务操作">
              <button className="tab" type="button" aria-pressed={rightTab === 'control'} onClick={() => setRightTab('control')}>
                审批与控制
              </button>
              <button className="tab" type="button" aria-pressed={rightTab === 'chat'} onClick={() => setRightTab('chat')}>
                监工对话
              </button>
            </div>
          </div>
          {detail && (
            <TaskChat
              key={`${detail.task.id}:${detail.task.proposalVersion}:${detail.task.executionRunId ?? ''}`}
              active={chatActive}
              connection={connection}
              taskStatus={detail.task.status}
              actionContext={detail}
              thread={thread}
              busy={busy}
              workers={chatWorkers}
              modelCatalog={modelCatalog}
              workerId={chatWorkerId}
              subtasks={detail.subtasks}
              onWorkerChange={setSelectedWorkerId}
              onDraftChange={editDraft}
              onAddFiles={addFiles}
              onRemoveFile={removeFile}
              onRetryFile={uploadFile}
              onSend={sendDraft}
              onAction={handleSupervisorAction}
              onResetSession={resetSession}
              onReload={() => void loadConversation(detail.task.id, true)}
            />
          )}
          <div className="pane-body control-body" hidden={rightTab !== 'control'}>
            {detail ? (
              <>
                <div>
                  <h3 className="content-label">当前状态</h3>
                  {detail.actionReceipts?.filter((r) => r.status === 'queued' || r.status === 'interrupted').map((r) => (
                    <p key={r.actionId} role="status" className={r.status === 'interrupted' ? 'action-feedback error' : 'action-feedback'}>
                      {r.subtaskId ?? '任务'} · {r.status === 'queued' ? '监工指令已排队' :
                        r.recovery ? r.detail : `指令中断，需重新下发。 ${r.detail}`}
                      {r.recovery && <>
                        <br />
                        {r.recovery.kind === 'reassign_subtask' ? '转派给' : '返工工人'} {r.recovery.workerId}
                        {r.recovery.instruction && <span> · {r.recovery.instruction}</span>}
                        <br />
                        <button
                          className="btn compact" type="button" disabled={busy || taskActionPending !== null || detail.pausing}
                          onClick={() => void runTaskAction('resumeAction', detail.task.id, async () => {
                            try {
                              await api(`/api/tasks/${encodeURIComponent(detail.task.id)}/actions/${encodeURIComponent(r.actionId)}/resume`, {
                                method: 'POST', body: JSON.stringify({ token: r.recovery!.token }),
                              });
                            } finally {
                              await loadDetail(detail.task.id);
                            }
                          })}
                        >恢复原指令</button>
                      </>}
                    </p>
                  ))}
                  {detail.deliveryPending && <div className="action-feedback error">
                    正在合入或核对上次发布结果。若已暂停，请先恢复仓库连接并继续执行。
                  </div>}
                  <div className="task-status-actions">
                    <span className={`badge ${detail.task.status}`}>{detail.task.status}</span>
                    {showPauseDiagnostics && (
                      <button className="btn compact" type="button" disabled={!canAskSupervisor} onClick={() => askSupervisor()}>
                        问主控原因
                      </button>
                    )}
                  </div>
                  {canReassignFromPanel && !detail.task.conflictInfo && (
                    <ReassignControls
                      key={`${detail.task.id}:${detail.task.proposalVersion}:${detail.task.executionRunId ?? ''}`}
                      subtasks={reassignableSubtasks}
                      workers={availableWorkers}
                      source="reassign-panel"
                      disabled={busy}
                      pending={thread.pendingAction === 'reassign-panel'}
                      feedback={thread.actionFeedback['reassign-panel']}
                      onAction={handleSupervisorAction}
                    />
                  )}
                </div>

                {(detail.task.status === 'RUNNING' || detail.task.status === 'VERIFYING') && (
                  <button
                    className="btn primary"
                    type="button"
                    disabled={taskActionPending !== null || detail.pausing}
                    onClick={() => void runTaskAction('pause', detail.task.id, async () => {
                      await pauseTask(detail.task.id);
                      await loadDetail(detail.task.id);
                      refreshTasks();
                    })}
                  >
                    <HubIcon name="pause" />
                    {taskActionPending === 'pause' || detail.pausing ? '正在暂停…' : '暂停执行'}
                  </button>
                )}

                {detail.task.status === 'PAUSED' && (
                  <div className="pause-box">
                    <strong>任务已手动暂停</strong>
                    <p>Worktree 与 Session 现场已保留，可随时一键继续，或在继续前调整未完成子任务的模型配置与执行实例。</p>
                    <button
                      className="btn primary"
                      type="button"
                      disabled={taskActionPending !== null}
                      onClick={() => void runTaskAction('resume', detail.task.id, async () => {
                        await resumeTask(detail.task.id);
                        await loadDetail(detail.task.id);
                        refreshTasks();
                      })}
                    >
                      <HubIcon name="play" />
                      {taskActionPending === 'resume' ? '正在继续…' : '继续执行'}
                    </button>
                  </div>
                )}

                {detail.task.mergeCommit && (
                  <div className="action-feedback success">
                    已合入本地分支 {detail.task.approvalSnapshot?.targetBranch ?? detail.task.targetBranch} · <code>{detail.task.mergeCommit}</code>
                    {detail.task.approvalSnapshot === null && <div>历史交付缺少新版验收证据。</div>}
                  </div>
                )}

                {detail.task.status === 'PENDING_APPROVAL' && (
                  <ApprovalPanel
                    key={`${detail.task.id}:${detail.task.proposalVersion}`}
                    disabled={proposalLocked}
                    snapshot={detail.task.approvalSnapshot}
                    onDecision={(type, comment, allowUnverified) => changeProposal({ type, comment, allowUnverified })}
                  />
                )}

                {(detail.task.status === 'NEW' || detail.task.status === 'PLANNING') && (
                  <PlanActions
                    key={detail.task.id}
                    taskId={detail.task.id}
                    workers={availableWorkers}
                    modelCatalog={modelCatalog}
                    running={Boolean(detail.plannerRunning)}
                    onStarted={() => void loadDetail(detail.task.id)}
                  />
                )}

                {detail.task.conflictInfo ? (
                  <ConflictDecision
                    key={detail.task.id}
                    taskId={detail.task.id}
                    conflict={detail.task.conflictInfo}
                    workers={availableWorkers}
                    canAct={detail.task.status === 'PAUSED_ATTENTION'}
                    onResolved={showConflictLogs}
                  />
                ) : showPauseDiagnostics && (() => {
                  const quotaPaused = detail.task.status === 'PAUSED_QUOTA';
                  const lastErrorLog = [...(currentTaskLogs?.entries ?? [])].reverse().find((log) => log.level === 'error')?.message;
                  const failedSubtaskErr = detail.subtasks.find((s) => s.errorMessage)?.errorMessage;
                  const diagnosticText = quotaPaused
                    ? '原执行实例暂不可用。'
                    : detail.task.summaryReport || failedSubtaskErr || lastErrorLog || '任务触发安全暂停。';
                  return (
                    <div className="control-stack">
                      <div className="diagnostic-box">
                        <strong>{quotaPaused ? '额度耗尽暂停' : '暂停原因与解决建议'}</strong>
                        {diagnosticText}
                        <p>可在「监工对话」中指定子任务和接手 CLI，确认后手动转派。处理完暂停原因后，也可点击「恢复执行」。</p>
                      </div>
                      <button className="btn" onClick={() => setTab('logs')}>
                        查看报错日志
                      </button>
                      <button
                        className="btn primary"
                        type="button"
                        disabled={taskActionPending !== null}
                        onClick={() => void runTaskAction('resume', detail.task.id, async () => {
                          await resumeTask(detail.task.id);
                          await loadDetail(detail.task.id);
                        })}
                      >
                        {taskActionPending === 'resume' ? '正在恢复…' : '↻ 恢复执行'}
                      </button>
                    </div>
                  );
                })()}

                {taskActionError && <p className="action-feedback error" role="alert">{taskActionError}</p>}

                {detail.task.status !== 'RUNNING' && detail.task.status !== 'PLANNING' && detail.task.status !== 'VERIFYING' && (
                  <div className="control-stack" style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                    {(detail.task.proposalMarkdown || detail.subtasks.length > 0) && (
                      <button
                        className="btn"
                        type="button"
                        disabled={taskActionPending !== null}
                        onClick={() => {
                          if (!window.confirm(`确定清空 ${detail.task.id} 的技术方案与子任务 DAG 并重置为 NEW 吗？（原始需求和附件会保留）`)) return;
                          void runTaskAction('reset', detail.task.id, async () => {
                            await resetTaskProposal(detail.task.id);
                            await loadDetail(detail.task.id);
                            refreshTasks();
                          });
                        }}
                      >
                        {taskActionPending === 'reset' ? '正在清空…' : '↺ 清空方案重新设计'}
                      </button>
                    )}
                    <button
                      className="btn danger"
                      type="button"
                      disabled={taskActionPending !== null}
                      onClick={() => {
                        if (!window.confirm(`确定永久删除需求 ${detail.task.id}「${detail.task.title}」吗？此操作不可恢复。`)) return;
                        void runTaskAction('delete', detail.task.id, async () => {
                          await deleteTask(detail.task.id);
                          if (activeSelection.current?.taskId === detail.task.id) setSelectedTaskId('');
                          refreshTasks();
                        });
                      }}
                    >
                      {taskActionPending === 'delete' ? '正在删除…' : '删除该需求'}
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="pane-empty">选择任务后可审批方案或控制执行。</div>
            )}
          </div>
          {!detail && rightTab === 'chat' && <div className="pane-body chat-empty">选择任务后查看监工对话。</div>}
        </section>
      </main>

      {showSettings && (
        <SettingsDrawer
          modelCatalog={modelCatalog}
          repos={repos}
          workers={workers}
          onRepoSaved={addRepoToList}
          onWorkerSaved={updateWorkerList}
          onSiyuanGroupsSaved={() => void loadGroups(true)}
          onClose={() => setShowSettings(false)}
        />
      )}
      <NewTaskDialog
        open={showNewModal}
        repoId={selectedRepoId}
        siyuanGroups={groups}
        onClose={() => setShowNewModal(false)}
        onCreated={selectCreatedTask}
      />
    </div>
  );
}
