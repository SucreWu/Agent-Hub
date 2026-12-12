import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, pauseAllTasks, pauseTask, resumeAllTasks, resumeTask } from './api';
import type { CliUsageResponse, CliUsageSummary, WorkerProfile } from './api';
import { HubIcon } from './HubIcon';
import type { HubConnection } from './useHubEvents';
import { WorkerAssignment, type WorkerAssignmentRecord } from './WorkerAssignment';

interface OverviewSubtask extends WorkerAssignmentRecord {
  id: string;
  title: string;
  status: string;
}

interface OverviewTask {
  id: string;
  repoId: string;
  title: string;
  status: string;
  subtasks: OverviewSubtask[];
}

interface Overview {
  tasks: OverviewTask[];
  workers: WorkerProfile[];
}

interface MissionBoardProps {
  usage?: CliUsageResponse | null;
  revision: number;
  connection: HubConnection;
  repoNames: ReadonlyMap<string, string>;
  onSelectTask: (taskId: string, repoId: string) => void;
}

interface Link {
  taskId: string;
  workerId: string;
  subtasks: OverviewSubtask[];
  running: boolean;
}

type FocusNode = { kind: 'task' | 'worker'; id: string };

const emptyOverview: Overview = { tasks: [], workers: [] };

const taskStatuses: Record<string, string> = {
  NEW: '新建',
  PLANNING: '规划中',
  PENDING_APPROVAL: '待审批',
  RUNNING: '执行中',
  VERIFYING: '验收中',
  PAUSED: '已暂停',
  PAUSED_QUOTA: '额度暂停',
  PAUSED_ATTENTION: '待处理',
  DONE: '已完成',
  FAILED: '失败',
};

const workerStatuses: Record<string, string> = {
  AVAILABLE: '可用',
  AUTH_EXPIRED: '鉴权过期',
  DISABLED: '已停用',
};

const engineNames: Record<WorkerProfile['engine'], string> = {
  codex: 'Codex',
  kimi: 'Kimi',
  agy: 'Antigravity',
  custom: '自定义',
};

const connectionLabels: Record<HubConnection, string> = {
  connected: '实时连接',
  connecting: '正在连接',
  disconnected: '连接中断 · 重连中',
};

function WorkerQuota({ workerId, quota }: { workerId: string; quota?: CliUsageSummary }) {
  if (!quota) return null;
  const quotaWorkerId = quota.quotaWorkerId ?? (quota.workerIds.length === 1 ? quota.workerIds[0] : undefined);
  if (workerId !== quotaWorkerId || quota.quotaStatus === 'unavailable') {
    return <div className="mission-worker-meta">所属引擎累计 {quota.localStats.totalRuns} 次调用</div>;
  }
  const primary = quota.windows.find((window) => window.remainingPercent !== null);
  return (
    <div className="mission-worker-meta" data-status={quota.quotaStatus} title={quota.remainingSummary}>
      {primary && quota.quotaStatus !== 'exhausted'
        ? `${primary.label} · 剩余额度 ${primary.remainingPercent}%` : quota.remainingSummary}
    </div>
  );
}

function useOverview(revision: number) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<Overview>('/api/overview', { signal: controller.signal, cache: 'no-store' })
        .then((data) => {
          if (controller.signal.aborted) return;
          setOverview(data);
          setError('');
        })
        .catch((reason: unknown) => {
          if (!controller.signal.aborted) {
            setError(reason instanceof Error ? reason.message : '读取总看板失败');
          }
        });
    }, 80);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [revision, attempt]);

  return {
    overview,
    error,
    retry: () => {
      setError('');
      setAttempt((current) => current + 1);
    },
  };
}

function mapOverview({ tasks, workers }: Overview) {
  const workerIds = new Set(workers.map(({ id }) => id));
  const occupancy = new Map<string, number>();
  const runningByTask = new Map<string, OverviewSubtask[]>();
  const links: Link[] = [];

  for (const task of tasks) {
    const assignments = new Map<string, Link>();
    const running: OverviewSubtask[] = [];
    for (const subtask of task.subtasks) {
      const { workerId, status } = subtask;
      const active = status === 'RUNNING';
      if (active) running.push(subtask);
      if (!workerIds.has(workerId)) continue;

      let link = assignments.get(workerId);
      if (!link) {
        link = { taskId: task.id, workerId, subtasks: [], running: false };
        assignments.set(workerId, link);
      }
      link.subtasks.push(subtask);
      if (active) {
        link.running = true;
        occupancy.set(workerId, (occupancy.get(workerId) ?? 0) + 1);
      }
    }
    runningByTask.set(task.id, running);
    links.push(...assignments.values());
  }

  return { links, occupancy, runningByTask };
}

function isEndpoint(link: Link, node: FocusNode) {
  return node.id === (node.kind === 'task' ? link.taskId : link.workerId);
}

function anchorPositions(rail: HTMLDivElement, origin: DOMRect) {
  const viewport = rail.getBoundingClientRect();
  const positions = new Map<string, { x: number; y: number }>();
  for (const anchor of rail.querySelectorAll<HTMLElement>('[data-port]')) {
    const rect = anchor.getBoundingClientRect();
    if (rect.left < viewport.left || rect.right > viewport.right) continue;
    const id = anchor.dataset.port;
    if (id === undefined) continue;
    positions.set(id, {
      x: rect.left + rect.width / 2 - origin.left,
      y: rect.top + rect.height / 2 - origin.top,
    });
  }
  return positions;
}

export function MissionBoard({ revision, connection, repoNames, onSelectTask, usage }: MissionBoardProps) {
  const { overview, error, retry } = useOverview(revision);
  const { tasks, workers } = overview ?? emptyOverview;
  const { links, occupancy, runningByTask } = useMemo(() => mapOverview(overview ?? emptyOverview), [overview]);
  const [hovered, setHovered] = useState<FocusNode | null>(null);
  const [focused, setFocused] = useState<FocusNode | null>(null);
  const [paths, setPaths] = useState<(Link & { path: string })[]>([]);
  const [batchAction, setBatchAction] = useState<'pause' | 'resume' | null>(null);
  const [batchFeedback, setBatchFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const [quickActionTaskId, setQuickActionTaskId] = useState<string | null>(null);
  const pausableTasks = tasks.filter((task) => task.status === 'RUNNING' || task.status === 'VERIFYING');
  const resumableTasks = tasks.filter((task) => task.status === 'PAUSED');
  const controlsLocked = batchAction !== null || quickActionTaskId !== null;
  const stageRef = useRef<HTMLDivElement>(null);
  const taskRailRef = useRef<HTMLDivElement>(null);
  const workerRailRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const highlighted = hovered ?? focused;
  const trace = highlighted ? links.filter((link) => isEndpoint(link, highlighted)) : [];
  const totalSlots = workers.reduce((total, worker) => total + worker.maxConcurrency, 0);
  const activeSlots = [...occupancy.values()].reduce((total, count) => total + count, 0);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    const taskRail = taskRailRef.current;
    const workerRail = workerRailRef.current;
    const svg = svgRef.current;
    if (!stage || !taskRail || !workerRail || !svg) return;

    const measure = () => {
      const bounds = svg.getBoundingClientRect();
      const sources = anchorPositions(taskRail, bounds);
      const targets = anchorPositions(workerRail, bounds);
      setPaths(links.flatMap((link) => {
        const start = sources.get(link.taskId);
        const end = targets.get(link.workerId);
        if (!start || !end) return [];
        const bend = (end.y - start.y) * 0.57;
        const path = `M ${start.x} ${start.y} C ${start.x} ${start.y + bend}, ${end.x} ${end.y - bend}, ${end.x} ${end.y}`;
        return [{ ...link, path }];
      }));
    };
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };

    const observer = new ResizeObserver(schedule);
    observer.observe(stage);
    for (const rail of [taskRail, workerRail]) {
      observer.observe(rail);
      rail.addEventListener('scroll', schedule, { passive: true });
      for (const card of rail.querySelectorAll('[data-board-card]')) observer.observe(card);
    }
    measure();
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      taskRail.removeEventListener('scroll', schedule);
      workerRail.removeEventListener('scroll', schedule);
    };
  }, [links]);

  const runBatchAction = async (kind: 'pause' | 'resume') => {
    if (batchAction || quickActionTaskId) return;
    setBatchAction(kind);
    setBatchFeedback(null);
    try {
      if (kind === 'pause') {
        const result = await pauseAllTasks();
        setBatchFeedback(result.failed.length > 0
          ? {
              text: `已暂停 ${result.pausedIds.length} 个任务 · ${result.failed.length} 个失败：`
                + result.failed.map(({ taskId, error }) => `${taskId}（${error}）`).join('、'),
              error: true,
            }
          : { text: `已一键暂停 ${result.pausedIds.length} 个任务` });
      } else {
        const result = await resumeAllTasks();
        setBatchFeedback(result.failed.length > 0
          ? {
              text: `已继续 ${result.resumedIds.length} 个任务 · ${result.failed.length} 个失败：`
                + result.failed.map(({ taskId, error }) => `${taskId}（${error}）`).join('、'),
              error: true,
            }
          : { text: `已一键继续 ${result.resumedIds.length} 个任务` });
      }
    } catch (error) {
      setBatchFeedback({
        text: error instanceof Error ? error.message : '批量操作请求失败',
        error: true,
      });
    } finally {
      setBatchAction(null);
      retry();
    }
  };

  const runTaskQuickAction = async (task: OverviewTask) => {
    if (quickActionTaskId || batchAction) return;
    const pausing = task.status === 'RUNNING' || task.status === 'VERIFYING';
    setQuickActionTaskId(task.id);
    setBatchFeedback(null);
    try {
      if (pausing) await pauseTask(task.id);
      else await resumeTask(task.id);
    } catch (error) {
      setBatchFeedback({
        text: `任务 ${task.id} ${pausing ? '暂停' : '继续'}失败：${error instanceof Error ? error.message : '请求失败'}`,
        error: true,
      });
    } finally {
      setQuickActionTaskId(null);
      retry();
    }
  };

  const nodeProps = (kind: FocusNode['kind'], id: string) => {
    const affected = highlighted?.kind === kind && highlighted.id === id ||
      trace.some((link) => isEndpoint(link, { kind, id }));
    return {
      'data-board-card': true,
      'data-highlighted': affected,
      onPointerEnter: () => setHovered({ kind, id }),
      onPointerLeave: () => setHovered(null),
      onFocus: () => setFocused({ kind, id }),
      onBlur: () => setFocused(null),
    };
  };

  return (
    <main className="mission-board" aria-labelledby="mission-heading">
      <div className="mission-inner">
        <header className="mission-header">
          <h1 id="mission-heading">总看板</h1>
          <div className="mission-header-actions">
            {pausableTasks.length > 0 && (
              <button type="button" className="btn compact" disabled={controlsLocked}
                onClick={() => void runBatchAction('pause')}>
                <HubIcon name="pause" />
                {batchAction === 'pause' ? '正在暂停…' : `一键暂停全部 (${pausableTasks.length})`}
              </button>
            )}
            {resumableTasks.length > 0 && (
              <button type="button" className="btn compact" disabled={controlsLocked}
                onClick={() => void runBatchAction('resume')}>
                <HubIcon name="play" />
                {batchAction === 'resume' ? '正在继续…' : `一键继续全部 (${resumableTasks.length})`}
              </button>
            )}
            <span className="mission-connection" data-connection={connection} role="status">
              <span className="dot" aria-hidden="true" />{connectionLabels[connection]}
            </span>
          </div>
        </header>

        <dl className="mission-metrics">
          <div><dt>任务总数</dt><dd>{overview ? tasks.length : '—'}</dd></div>
          <div><dt>执行中任务</dt><dd className="metric-active">{overview ? tasks.filter((task) => task.status === 'RUNNING').length : '—'}</dd></div>
          <div><dt>可用实例</dt><dd>{overview ? workers.filter((worker) => worker.status === 'AVAILABLE').length : '—'}{overview && <small> / {workers.length}</small>}</dd></div>
          <div><dt>活跃槽位</dt><dd>{overview ? activeSlots : '—'}{overview && <small> / {totalSlots}</small>}</dd></div>
        </dl>

        {error && (
          <div className="mission-feedback">
            <span role="alert">{overview ? '总览更新失败' : '无法加载总览'} · {error}</span>
            <button type="button" className="btn compact" onClick={retry}>重试</button>
          </div>
        )}

        {batchFeedback && (
          <div className="mission-feedback" role={batchFeedback.error ? 'alert' : 'status'}>
            <span>{batchFeedback.text}</span>
            <button type="button" className="btn compact" onClick={() => setBatchFeedback(null)}>关闭</button>
          </div>
        )}

        <div className="mission-stage" ref={stageRef} aria-busy={!overview && !error}>
          <svg ref={svgRef} className="mission-links" aria-hidden="true">
            {[...paths].sort((a, b) => Number(a.running) - Number(b.running)).map((link) => {
              const selected = highlighted ? isEndpoint(link, highlighted) : false;
              const subtaskLabels = link.subtasks.map(({ id, reassignedFrom, workerId }) => reassignedFrom
                ? `${id} · ${reassignedFrom} 已转派 → ${workerId}`
                : id);
              return (
                <g key={JSON.stringify([link.taskId, link.workerId])}
                  className="mission-link" data-running={link.running} data-selected={selected}
                  data-muted={Boolean(highlighted) && !selected}>
                  <title>{`${link.taskId} → ${link.workerId}\n${subtaskLabels.join('\n')}`}</title>
                  <path className="mission-link-base" d={link.path} />
                  {link.running && <path className="mission-link-pulse" d={link.path} pathLength="100" />}
                </g>
              );
            })}
          </svg>

          <section className="mission-band" aria-labelledby="task-rail-title">
            <div className="mission-band-heading">
              <HubIcon name="branch" />
              <h2 id="task-rail-title">任务轨道</h2>
            </div>
            <div className="mission-rail mission-task-rail" ref={taskRailRef}>
              {tasks.map((task) => {
                const running = runningByTask.get(task.id) ?? [];
                const reassigned = task.subtasks.filter(({ reassignedFrom }) => reassignedFrom);
                return (
                  <div key={task.id} className="mission-card mission-task" {...nodeProps('task', task.id)}>
                    <button type="button" className="mission-task-main" onClick={() => onSelectTask(task.id, task.repoId)}>
                      <span className="mission-card-meta">
                        <span className="record-id">{task.id}</span>
                        <span className={`badge ${task.status}`} title={task.status}>{taskStatuses[task.status] ?? task.status}</span>
                      </span>
                      <strong className="mission-card-title" title={task.title}>{task.title}</strong>
                      <span className="mission-task-repo" title={repoNames.get(task.repoId) ?? task.repoId}>
                        <HubIcon name="branch" size={12} /> <span>{repoNames.get(task.repoId) ?? task.repoId}</span>
                      </span>
                      {reassigned.length > 0 && (
                        <span className="mission-reassignments">
                          {reassigned.map((subtask) => (
                            <span className="mission-reassignment" key={subtask.id}>
                              <span className="record-id" title={`${subtask.id} · ${subtask.title}`}>{subtask.id}</span>
                              <WorkerAssignment {...subtask} />
                            </span>
                          ))}
                        </span>
                      )}
                      <span className="mission-card-foot">
                        <span className="mission-subtasks" title={running.map(({ id, title }) => `${id} · ${title}`).join('\n') || undefined}>
                          <span>{task.subtasks.length} 项子任务</span>
                          {running.length > 0 && (
                            <span className="badge RUNNING mission-subtask-badge">
                              {running.length === 1 ? running[0].id : `${running.length} 执行中`}
                            </span>
                          )}
                        </span>
                        <HubIcon name="arrow" size={14} />
                      </span>
                      <span className="mission-port" data-port={task.id} aria-hidden="true" />
                    </button>
                    {(task.status === 'RUNNING' || task.status === 'VERIFYING' || task.status === 'PAUSED') && (
                      <div className="mission-card-actions">
                        {(() => {
                          const pausing = task.status === 'RUNNING' || task.status === 'VERIFYING';
                          const pending = quickActionTaskId === task.id;
                          return (
                            <button type="button"
                              className={`btn compact${pausing ? '' : ' primary'}`}
                              disabled={controlsLocked}
                              onClick={() => void runTaskQuickAction(task)}>
                              <HubIcon name={pausing ? 'pause' : 'play'} />
                              {pending ? (pausing ? '正在暂停…' : '正在继续…') : pausing ? '暂停' : '继续'}
                            </button>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                );
              })}
              {tasks.length === 0 && (
                <div className="mission-empty">{overview ? '暂无任务' : error ? '总览暂不可用' : '正在读取任务…'}</div>
              )}
            </div>
          </section>

          <div className="mission-corridor" aria-label="链路图例">
            <div className="mission-legend">
              <span><i className="legend-line active" />执行中</span>
              <span><i className="legend-line" />已分配</span>
            </div>
          </div>

          <section className="mission-band" aria-labelledby="worker-rail-title">
            <div className="mission-band-heading">
              <HubIcon name="terminal" />
              <h2 id="worker-rail-title">CLI 算力池</h2>
            </div>
            <div className="mission-rail mission-worker-rail" ref={workerRailRef}>
              {workers.map((worker) => {
                const active = occupancy.get(worker.id) ?? 0;
                const max = worker.maxConcurrency;
                const status = workerStatuses[worker.status] ?? worker.status;
                const quota = usage?.items.find((item) => item.engine === worker.engine);
                return (
                  <article key={worker.id} className="mission-card mission-worker" tabIndex={0} {...nodeProps('worker', worker.id)}
                    aria-label={`${worker.name} · ${engineNames[worker.engine]} · ${status} · 活跃槽位 ${active} / ${max}`}>
                    <div className="mission-card-meta">
                      <span className="mission-engine">{engineNames[worker.engine]}</span>
                      <span className="mission-worker-status" title={worker.lastError ?? worker.status}>
                        <span className={`dot ${worker.status}`} aria-hidden="true" />
                        {status}
                      </span>
                    </div>
                    <strong className="mission-card-title" title={worker.name}>{worker.name}</strong>
                    <span className="record-id" title={worker.id}>{worker.id}</span>
                    <div className="mission-worker-meta">
                      {worker.model || '默认模型'}{worker.reasoningEffort && ` / ${worker.reasoningEffort}`}
                    </div>
                    <WorkerQuota workerId={worker.id} quota={quota} />
                    <div className="mission-capacity" data-saturated={max > 0 && active >= max}>
                      <div><span>活跃槽位</span><strong>{active}<small> / {max}</small></strong></div>
                      <meter min={0} max={Math.max(1, max)} value={Math.min(active, max)} aria-label="槽位使用率" />
                    </div>
                    <span className="mission-port" data-port={worker.id} aria-hidden="true" />
                  </article>
                );
              })}
              {workers.length === 0 && (
                <div className="mission-empty">{overview ? '暂无 CLI 实例' : error ? '总览暂不可用' : '正在读取实例…'}</div>
              )}
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
