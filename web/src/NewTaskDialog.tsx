import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import {
  api,
  createIdempotencyKey,
  deleteTempAttachment,
  fetchRepoBranches,
  formatFileSize,
  MAX_ATTACHMENT_SIZE,
  MAX_ATTACHMENT_SIZE_MB,
  openTempAttachment,
  planTask,
  uploadAttachments,
  uploadTempAttachment,
  type PlannerWorker,
  type RepoBranchesResponse,
  type RepoRecord,
  type SiyuanGroup,
  type TaskRecord,
} from './api';
import { AttachmentPicker } from './TaskAttachments';

const architectWorkers = {
  antigravity: 'agy-coder',
  manual: null,
  'codex-main': 'codex-main',
  'kimi-coder': 'kimi-coder',
} as const;

type ArchitectDriver = keyof typeof architectWorkers;

const invalidBranchMessage = '分支名格式不合法：不能包含空白、“..”或调度器保留前缀，不能以“-”或“/”开头，也不能使用 HEAD。';

function isValidCustomBranch(name: string): boolean {
  return name !== 'HEAD'
    && !/\s|\.\.|agent-(run|candidate)\//.test(name)
    && !name.startsWith('-')
    && !name.startsWith('/');
}

interface PendingAttachment {
  clientId: string;
  file: File;
  tempId?: string;
  opening?: boolean;
}

let nextAttachmentClientId = 0;

function createAttachmentClientId(): string {
  nextAttachmentClientId += 1;
  return `pending-attachment-${nextAttachmentClientId}`;
}

interface NewTaskDialogProps {
  open: boolean;
  repoId: string;
  repos?: readonly RepoRecord[];
  siyuanGroups?: readonly SiyuanGroup[];
  onClose: () => void;
  onCreated: (task: TaskRecord) => void;
}

export function NewTaskDialog({ open, repoId, repos = [], siyuanGroups = [], onClose, onCreated }: NewTaskDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const submittingRef = useRef(false);
  const [title, setTitle] = useState('');
  const [requirement, setRequirement] = useState('');
  const [driver, setDriver] = useState<ArchitectDriver>('antigravity');
  const [draftGroupId, setDraftGroupId] = useState('');
  const [draftRepoId, setDraftRepoId] = useState('');
  const [selectedBranch, setSelectedBranch] = useState('');
  const [customBranch, setCustomBranch] = useState('');
  const [branchesData, setBranchesData] = useState<RepoBranchesResponse | null>(null);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesError, setBranchesError] = useState('');
  const [files, setFiles] = useState<PendingAttachment[]>([]);
  const [created, setCreated] = useState<{ task: TaskRecord; workerId: PlannerWorker | null } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const filesRef = useRef<PendingAttachment[]>([]);
  const tempIdsRef = useRef<Set<string>>(new Set());
  const validDraftGroupId = siyuanGroups.some((group) => group.id === draftGroupId) ? draftGroupId : '';
  const groupId = created ? created.task.siyuanNotebookId ?? '' : validDraftGroupId;
  const missingGroup = groupId && !siyuanGroups.some((group) => group.id === groupId);
  const hasDraftRepo = repos.some((repo) => repo.id === draftRepoId);
  const defaultRepoId = repos.some((repo) => repo.id === repoId) ? repoId : repos[0]?.id ?? repoId;
  const activeRepoId = created ? created.task.repoId : (hasDraftRepo ? draftRepoId : defaultRepoId);
  const selectedRepo = repos.find((repo) => repo.id === activeRepoId);
  const defaultBranchLabel = branchesData?.defaultBranch || selectedRepo?.defaultBranch || 'main';
  const fieldsLocked = pending || created !== null;
  const customName = customBranch.trim();
  const customBranchError = customName && !isValidCustomBranch(customName) ? invalidBranchMessage : '';
  let branchHint = customBranchError;
  if (customName && !customBranchError) {
    if (!branchesData) {
      branchHint = `将优先使用自定义分支 \`${customName}\`。`;
    } else if (branchesData.branches.includes(customName)) {
      branchHint = `本地已存在分支 \`${customName}\`，将直接使用`;
    } else {
      branchHint = `本地不存在分支 \`${customName}\`，创建需求时将基于 \`${defaultBranchLabel}\` 自动新建本地分支`;
    }
  }

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  const releaseTempAttachments = () => {
    for (const tempId of tempIdsRef.current) {
      void deleteTempAttachment(tempId).catch(() => undefined);
    }
    tempIdsRef.current.clear();
  };

  useEffect(() => () => releaseTempAttachments(), []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open) {
      setDraftRepoId('');
    } else if (!hasDraftRepo) {
      setDraftRepoId(defaultRepoId);
    }
  }, [open, hasDraftRepo, defaultRepoId]);

  useEffect(() => {
    setSelectedBranch('');
    setCustomBranch('');
    setError((current) => current === invalidBranchMessage ? '' : current);
  }, [activeRepoId]);

  useEffect(() => {
    setBranchesData(null);
    setBranchesError('');
    if (!open || !activeRepoId) {
      setBranchesLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setBranchesLoading(true);
    void fetchRepoBranches(activeRepoId, signal)
      .then((data) => {
        if (!signal.aborted) setBranchesData(data);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) setBranchesError(error instanceof Error ? error.message : '读取仓库分支失败');
      })
      .finally(() => {
        if (!signal.aborted) setBranchesLoading(false);
      });
    return () => controller.abort();
  }, [open, activeRepoId]);

  const addFiles = (selected: File[]) => {
    setFiles((current) => [
      ...current,
      ...selected.map((file) => ({ clientId: createAttachmentClientId(), file })),
    ]);
  };

  const updateFile = (clientId: string, patch: Partial<Omit<PendingAttachment, 'clientId'>>) => {
    setFiles((current) => current.map((item) => (item.clientId === clientId ? { ...item, ...patch } : item)));
  };

  const viewFile = async (item: PendingAttachment) => {
    if (item.file.size > MAX_ATTACHMENT_SIZE) {
      setError(`${item.file.name}：单个附件不能超过 ${MAX_ATTACHMENT_SIZE_MB} MB`);
      return;
    }
    setError('');
    updateFile(item.clientId, { opening: true });
    try {
      let tempId = item.tempId;
      if (!tempId) {
        const temp = await uploadTempAttachment(item.file);
        tempId = temp.tempId;
        if (!filesRef.current.some((entry) => entry.clientId === item.clientId)) {
          // 条目在等待上传期间已被移除，立即释放刚生成的临时文件。
          void deleteTempAttachment(temp.tempId).catch(() => undefined);
          return;
        }
        tempIdsRef.current.add(temp.tempId);
        updateFile(item.clientId, { tempId: temp.tempId });
      }
      await openTempAttachment(tempId);
    } catch (error) {
      setError(`${item.file.name}：${error instanceof Error ? error.message : '打开附件失败'}`);
    } finally {
      updateFile(item.clientId, { opening: false });
    }
  };

  const removeFile = (item: PendingAttachment) => {
    setFiles((current) => current.filter((entry) => entry.clientId !== item.clientId));
    if (item.tempId) {
      tempIdsRef.current.delete(item.tempId);
      void deleteTempAttachment(item.tempId).catch(() => undefined);
    }
  };

  const pasteImage = (event: ClipboardEvent<HTMLDialogElement>) => {
    const { files, items } = event.clipboardData;
    const images = Array.from(files).filter((file) => file.type.startsWith('image/'));
    if (images.length === 0) {
      for (const item of Array.from(items)) {
        if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
        const file = item.getAsFile();
        if (file) images.push(file);
      }
    }
    if (images.length === 0) return;
    event.preventDefault();
    if (!pending) addFiles(images);
  };

  const finish = (task: TaskRecord) => {
    releaseTempAttachments();
    setTitle('');
    setRequirement('');
    setDraftGroupId('');
    setDraftRepoId('');
    setSelectedBranch('');
    setCustomBranch('');
    setFiles([]);
    setCreated(null);
    setError('');
    onCreated(task);
  };

  const close = () => {
    if (pending) return;
    if (created) {
      finish(created.task);
    } else {
      // 取消时释放临时附件，但保留已选文件便于重新打开后继续编辑。
      releaseTempAttachments();
      setFiles((current) => current.map(({ clientId, file }) => ({ clientId, file })));
      onClose();
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current || (!created && (!activeRepoId || !title.trim()))) return;
    const custom = customBranch.trim();
    const chosenBranch = custom || selectedBranch.trim();
    if (!created && customBranchError) {
      setError(customBranchError);
      return;
    }
    submittingRef.current = true;
    setPending(true);
    setError('');
    try {
      let job = created;
      if (!job) {
        // 只推迟首次规划，保留原架构师，便于打回后由同一实例重规划。
        const hasFiles = files.length > 0;
        const task = await api<TaskRecord>('/api/tasks', {
          method: 'POST',
          body: JSON.stringify({
            repoId: activeRepoId,
            title: title.trim(),
            requirement: requirement.trim(),
            architectDriver: driver,
            ...(hasFiles && architectWorkers[driver] ? { deferPlanning: true } : {}),
            siyuanNotebookId: groupId || null,
            ...(chosenBranch ? { targetBranch: chosenBranch, createBranchIfMissing: true } : {}),
          }),
        }, { idempotencyKey: createIdempotencyKey() });
        job = { task, workerId: hasFiles ? architectWorkers[driver] : null };
        setCreated(job);
      }

      const { failed } = await uploadAttachments(job.task.id, files);
      const remaining = [...files];
      const failedItems: PendingAttachment[] = failed.map(({ file, tempId }) => {
        const index = remaining.findIndex((entry) => entry.file === file);
        const original = index >= 0 ? remaining.splice(index, 1)[0] : undefined;
        return { clientId: original?.clientId ?? createAttachmentClientId(), file, tempId };
      });
      setFiles(failedItems);
      if (failed.length > 0) {
        setError(failed.map(({ file, message }) => `${file.name}：${message}`).join('\n'));
        return;
      }
      if (job.workerId) await planTask(job.task.id, job.workerId);
      finish(job.task);
    } catch (error) {
      setError(error instanceof Error ? error.message : '提交需求失败');
    } finally {
      submittingRef.current = false;
      setPending(false);
    }
  };

  return (
    <dialog
      className="new-task-dialog"
      ref={dialogRef}
      aria-labelledby="new-task-title"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onPaste={pasteImage}
    >
      <form className="new-task-form" onSubmit={(event) => void submit(event)}>
        <strong id="new-task-title">新建需求任务</strong>
        <section className="new-task-branch-group" aria-label="仓库与分支">
          <div className="new-task-branch-row">
            {repos.length > 0 && (
              <label>
                目标仓库
                <select
                  aria-label="目标仓库"
                  value={activeRepoId}
                  disabled={fieldsLocked}
                  onChange={(event) => setDraftRepoId(event.target.value)}
                >
                  {repos.map((repo) => (
                    <option key={repo.id} value={repo.id}>
                      {repo.name}（默认：{repo.defaultBranch}）
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              仓库分支（可选）
              <select
                aria-label="仓库分支"
                value={selectedBranch}
                disabled={fieldsLocked || branchesLoading}
                onChange={(event) => setSelectedBranch(event.target.value)}
              >
                <option value="">默认分支（{defaultBranchLabel}）</option>
                {branchesData?.branches.map((branch) => (
                  <option key={branch} value={branch}>
                    {branch}{branch === branchesData.currentBranch ? '（当前）' : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {branchesLoading && <p className="new-task-branch-hint" role="status">正在加载本地分支…</p>}
          {branchesError && <p className="new-task-branch-hint error" role="status">本地分支加载失败：{branchesError}</p>}
          <label>
            新建/自定义本地分支（可选）
            <input
              aria-label="自定义本地分支"
              aria-invalid={Boolean(customBranchError)}
              aria-describedby={branchHint ? 'new-task-branch-hint' : undefined}
              placeholder="输入新分支名（不存在将自动在本地创建），留空则使用上方所选分支"
              value={customBranch}
              disabled={fieldsLocked}
              onChange={(event) => {
                setCustomBranch(event.target.value);
                if (error === invalidBranchMessage) setError('');
              }}
            />
          </label>
          {branchHint && (
            <p
              id="new-task-branch-hint"
              className={customBranchError ? 'new-task-branch-hint error' : 'new-task-branch-hint'}
              role={error === invalidBranchMessage ? 'alert' : 'status'}
            >
              {branchHint}
            </p>
          )}
        </section>
        <input
          aria-label="需求标题"
          placeholder="需求标题（如：接入思源笔记双向同步）"
          value={title}
          disabled={pending || created !== null}
          onChange={(event) => setTitle(event.target.value)}
          required
        />
        <textarea
          aria-label="详细描述"
          rows={5}
          placeholder="详细描述需求、约束与验收标准…"
          value={requirement}
          disabled={pending || created !== null}
          onChange={(event) => setRequirement(event.target.value)}
        />
        <section className="task-attachments" aria-label="待上传附件">
          <div className="attachment-toolbar">
            <AttachmentPicker label="选择附件" disabled={pending} onFiles={addFiles} />
            <span className="attachment-hint">按 Ctrl+V 粘贴截图，单个附件最多 {MAX_ATTACHMENT_SIZE_MB} MB</span>
          </div>
          {files.length > 0 && (
            <ul className="attachment-list new-task-files">
              {files.map((item) => (
                <li className="attachment-row" key={item.clientId}>
                  <span className="attachment-name">{item.file.name}</span>
                  <span className="attachment-size">{formatFileSize(item.file.size)}</span>
                  <div className="attachment-actions">
                    <button
                      className="btn compact"
                      type="button"
                      disabled={pending || item.opening}
                      aria-label={`查看 ${item.file.name}`}
                      onClick={() => void viewFile(item)}
                    >
                      {item.opening ? '打开中…' : '查看'}
                    </button>
                    <button
                      className="btn compact"
                      type="button"
                      disabled={pending}
                      aria-label={`移除 ${item.file.name}`}
                      onClick={() => removeFile(item)}
                    >
                      移除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
        <label className="new-task-driver">
          思源笔记本分组
          <select value={groupId} disabled={pending || created !== null} onChange={(event) => setDraftGroupId(event.target.value)}>
            <option value="">未分组</option>
            {siyuanGroups.map((group) => (
              <option key={group.id} value={group.id}>
                {siyuanGroups.some((item) => item.id !== group.id && item.name === group.name)
                  ? `${group.name}（ID：${group.id}）`
                  : group.name}
              </option>
            ))}
            {missingGroup && <option value={groupId}>{groupId}</option>}
          </select>
        </label>
        <label className="new-task-driver">
          架构师驱动
          <select value={driver} disabled={pending || created !== null} onChange={(event) => setDriver(event.target.value as ArchitectDriver)}>
            <option value="antigravity">自动调用 agy CLI 出方案（antigravity）</option>
            <option value="manual">等待对话窗口手工出方案（manual）</option>
            <option value="codex-main">自动调用 Codex CLI 出方案</option>
            <option value="kimi-coder">自动调用 Kimi CLI 出方案</option>
          </select>
        </label>
        {error && error !== invalidBranchMessage && (
          <p className="action-feedback error attachment-error" role="alert">{error}</p>
        )}
        {created && !pending && <p className="attachment-hint" role="status">已创建任务 {created.task.id}。</p>}
        <div className="new-task-actions">
          <button className="btn" type="button" disabled={pending} onClick={close}>
            {created ? '查看任务' : '取消'}
          </button>
          <button className="btn primary" type="submit" disabled={pending || (!created && (!activeRepoId || !title.trim()))}>
            {pending ? '处理中…' : created ? '继续提交' : '创建'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
