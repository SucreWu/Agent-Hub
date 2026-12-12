import { useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, FormEvent } from 'react';
import { createRepo, deleteRepo, fetchRepoBranches, inspectRepoDirectory, pickRepoDirectory, updateRepo } from '../api';
import type { RepoBranchesResponse, RepoInspectResponse, RepoRecord } from '../api';
import { FeedbackMessage, failure, type Feedback } from './shared';

export interface RepoSettingsProps {
  active: boolean;
  repos: RepoRecord[];
  onSaved: (repo: RepoRecord) => void;
  onDeleted?: (repoId: string) => void;
}

interface MultiDraft {
  checked: boolean;
  name: string;
  branch: string;
}

export function normalizePastedPath(raw: string): string {
  let value = raw.trim();
  while (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      value = value.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return value;
}

/** 单个受管仓库的行内编辑器：加载本地分支列表，支持切换默认分支 / 名称 / 校验命令。 */
function RepoEditor({ repo, onSaved }: { repo: RepoRecord; onSaved: (repo: RepoRecord) => void }) {
  const [branches, setBranches] = useState<RepoBranchesResponse | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [name, setName] = useState(repo.name);
  const [branch, setBranch] = useState(repo.defaultBranch === 'main' ? '' : repo.defaultBranch);
  const [verifyCommand, setVerifyCommand] = useState(repo.verifyCommand ?? '');
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchRepoBranches(repo.id, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setBranches(result);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setBranchError(error instanceof Error ? error.message : '加载分支列表失败');
      });
    return () => controller.abort();
  }, [repo.id]);

  const list = branches?.branches ?? [];
  const showSelect = branches !== null && branches.isGitRepo && list.length > 0;
  const keepBranch = repo.defaultBranch !== 'main' && repo.defaultBranch !== '' && !list.includes(repo.defaultBranch);
  const branchFallback = showSelect
    ? null
    : branches !== null && !branches.isGitRepo
      ? '该目录不是 Git 仓库，请手动填写默认分支'
      : (branchError ?? '未能加载分支列表，请手动填写默认分支');

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim()) {
      setFeedback({ type: 'error', message: '请填写仓库名称' });
      return;
    }
    setPending(true);
    setFeedback(null);
    try {
      const updated = await updateRepo(repo.id, {
        name: name.trim(),
        defaultBranch: branch || 'main',
        verifyCommand: verifyCommand.trim(),
      });
      onSaved(updated);
      setFeedback({ type: 'success', message: `已保存仓库「${updated.name}」` });
    } catch (error) {
      setFeedback(failure(error, '保存仓库失败'));
    } finally {
      setPending(false);
    }
  };

  return (
    <form className="settings-form" onSubmit={(event) => void save(event)}>
      <div className="settings-fields">
        <label>
          仓库名称
          <input name="repoEditName" value={name} onChange={(event) => setName(event.target.value)} required />
        </label>
        <label>
          默认分支（非必填，不选默认 main）
          {showSelect ? (
            <select name="repoEditBranch" value={branch} onChange={(event) => setBranch(event.target.value)}>
              <option value="">默认（main）</option>
              {list.map((item) => (
                <option key={item} value={item}>
                  {item}{item === branches!.currentBranch ? '（当前）' : ''}
                </option>
              ))}
              {keepBranch && <option value={repo.defaultBranch}>{repo.defaultBranch}（当前默认）</option>}
            </select>
          ) : (
            <>
              <input
                name="repoEditBranch"
                value={branch}
                onChange={(event) => setBranch(event.target.value)}
                placeholder="main"
              />
              {branchFallback && <span className="settings-hint">{branchFallback}</span>}
            </>
          )}
        </label>
        <label className="settings-wide">
          校验命令（可选）
          <input
            name="repoEditVerify"
            value={verifyCommand}
            onChange={(event) => setVerifyCommand(event.target.value)}
            placeholder="npm run build"
          />
        </label>
      </div>
      <div className="settings-actions">
        <button className="btn primary" type="submit" disabled={pending}>{pending ? '正在保存…' : '保存'}</button>
      </div>
      <FeedbackMessage feedback={feedback} />
    </form>
  );
}

/** 已注册受管仓库列表项：展示信息，支持展开行内编辑与两步确认删除。 */
function RepoListItem({ repo, onSaved, onDeleted }: { repo: RepoRecord } & Pick<RepoSettingsProps, 'onSaved' | 'onDeleted'>) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const remove = async () => {
    setDeleting(true);
    setFeedback(null);
    try {
      await deleteRepo(repo.id);
      setFeedback({ type: 'success', message: `已删除仓库「${repo.name}」` });
      onDeleted?.(repo.id);
    } catch (error) {
      setFeedback(failure(error, '删除仓库失败'));
      setConfirming(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <li className="settings-repo-item">
      <div className="settings-repo-head">
        <strong>{repo.name}</strong>
        <div className="settings-repo-actions">
          <button
            className="btn"
            type="button"
            aria-expanded={editing}
            disabled={deleting}
            onClick={() => {
              setEditing((current) => !current);
              setFeedback(null);
            }}
          >
            {editing ? '收起配置' : '配置 / 切分支'}
          </button>
          {confirming ? (
            <>
              <button className="btn danger" type="button" disabled={deleting} onClick={() => void remove()}>
                {deleting ? '正在删除…' : '确认删除'}
              </button>
              <button className="btn" type="button" disabled={deleting} onClick={() => setConfirming(false)}>取消</button>
            </>
          ) : (
            <button className="btn ghost" type="button" disabled={deleting} onClick={() => setConfirming(true)}>删除</button>
          )}
        </div>
      </div>
      <code className="settings-repo-path">{repo.path}</code>
      <dl className="settings-repo-meta">
        <div>
          <dt>默认分支</dt>
          <dd><code>{repo.defaultBranch || 'main'}</code></dd>
        </div>
        <div>
          <dt>校验命令</dt>
          <dd>{repo.verifyCommand ? <code>{repo.verifyCommand}</code> : <span className="settings-hint">未配置</span>}</dd>
        </div>
      </dl>
      <FeedbackMessage feedback={feedback} />
      {editing && <RepoEditor repo={repo} onSaved={onSaved} />}
    </li>
  );
}

export function RepoSettings({ active, repos, onSaved, onDeleted }: RepoSettingsProps) {
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [nameInput, setNameInput] = useState('');
  const [pathInput, setPathInput] = useState('');
  const [manualBranch, setManualBranch] = useState('');
  const [verifyInput, setVerifyInput] = useState('');
  const [inspection, setInspection] = useState<RepoInspectResponse | null>(null);
  const [inspectionError, setInspectionError] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [singleBranch, setSingleBranch] = useState('');
  const [multiDrafts, setMultiDrafts] = useState<Record<string, MultiDraft>>({});
  const inspectAbortRef = useRef<AbortController | null>(null);
  const pickAbortRef = useRef<AbortController | null>(null);

  const singleEntry = inspection && inspection.mode === 'single' ? inspection.repos[0] : undefined;
  const showManualBranch = !inspection || inspection.mode === 'none';

  useEffect(() => () => {
    inspectAbortRef.current?.abort();
    pickAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    const picker = pickAbortRef.current;
    if (active || !picker) return;
    pickAbortRef.current = null;
    picker.abort();
    setPicking(false);
  }, [active]);

  const updateDraft = (path: string, patch: Partial<MultiDraft>) => {
    const fallback: MultiDraft = { checked: false, name: '', branch: '' };
    setMultiDrafts((current) => ({
      ...current,
      [path]: { ...fallback, ...current[path], ...patch },
    }));
  };

  const detect = async (overridePath?: string) => {
    const path = normalizePastedPath(overridePath ?? pathInput);
    if (!path) {
      setFeedback({ type: 'error', message: '请先填写目录路径' });
      return;
    }
    if (path !== pathInput) setPathInput(path);
    inspectAbortRef.current?.abort();
    const controller = new AbortController();
    inspectAbortRef.current = controller;
    setInspecting(true);
    setInspection(null);
    setInspectionError(null);
    setFeedback(null);
    try {
      const result = await inspectRepoDirectory(path, controller.signal);
      if (controller.signal.aborted) return;
      setInspection(result);
      if (result.mode === 'single') {
        setSingleBranch('');
        const entry = result.repos[0];
        if (entry) setNameInput((current) => current.trim() || entry.name);
      } else if (result.mode === 'multi') {
        const drafts: Record<string, MultiDraft> = {};
        for (const entry of result.repos) {
          drafts[entry.path] = { checked: !entry.alreadyAdded, name: entry.name, branch: '' };
        }
        setMultiDrafts(drafts);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setInspectionError(error instanceof Error ? error.message : '检测目录失败');
    } finally {
      if (inspectAbortRef.current === controller) setInspecting(false);
    }
  };

  const chooseDirectory = async () => {
    if (!active || pickAbortRef.current) return;
    const initialPath = normalizePastedPath(pathInput);
    if (initialPath !== pathInput) setPathInput(initialPath);
    const controller = new AbortController();
    pickAbortRef.current = controller;
    setPicking(true);
    setFeedback(null);
    try {
      const result = await pickRepoDirectory(initialPath || undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (result.cancelled || !result.path?.trim()) return;
      const selected = normalizePastedPath(result.path);
      setPathInput(selected);
      await detect(selected);
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof Error ? error.message : '无法唤起系统目录选择器';
      setFeedback({
        type: 'error',
        message: `${reason}。也可以直接在输入框粘贴本地目录路径，再点击“检测目录”`,
      });
    } finally {
      if (pickAbortRef.current === controller) {
        pickAbortRef.current = null;
        if (!controller.signal.aborted) setPicking(false);
      }
    }
  };

  const handlePathPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData('text');
    const normalized = normalizePastedPath(text);
    if (normalized === text) return;
    event.preventDefault();
    const input = event.currentTarget;
    const start = input.selectionStart ?? pathInput.length;
    const end = input.selectionEnd ?? start;
    setPathInput(pathInput.slice(0, start) + normalized + pathInput.slice(end));
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const name = nameInput.trim();
    let path = normalizePastedPath(pathInput);
    let branch = manualBranch.trim();
    if (singleEntry) {
      path = singleEntry.path;
      branch = singleBranch;
    }
    if (!name || !path) {
      setFeedback({ type: 'error', message: '请填写仓库名称和本地路径' });
      return;
    }
    setPending(true);
    setFeedback(null);
    try {
      const repo = await createRepo({ name, path, defaultBranch: branch || 'main', verifyCommand: verifyInput.trim() });
      setNameInput('');
      setPathInput('');
      setManualBranch('');
      setVerifyInput('');
      setInspection(null);
      setInspectionError(null);
      setSingleBranch('');
      setMultiDrafts({});
      onSaved(repo);
      setFeedback({ type: 'success', message: `已添加仓库「${repo.name}」` });
    } catch (error) {
      setFeedback(failure(error, '添加仓库失败'));
    } finally {
      setPending(false);
    }
  };

  const batchAdd = async () => {
    const entries = (inspection?.repos ?? []).filter((entry) => multiDrafts[entry.path]?.checked);
    if (!entries.length) {
      setFeedback({ type: 'error', message: '请先勾选要添加的仓库' });
      return;
    }
    setPending(true);
    setFeedback(null);
    const succeeded: string[] = [];
    const failures: string[] = [];
    for (const entry of entries) {
      const draft = multiDrafts[entry.path];
      try {
        const repo = await createRepo({
          name: draft.name.trim() || entry.name,
          path: entry.path,
          defaultBranch: draft.branch || 'main',
          verifyCommand: verifyInput.trim(),
        });
        onSaved(repo);
        succeeded.push(entry.path);
      } catch (error) {
        failures.push(`${entry.name}：${error instanceof Error ? error.message : '添加失败'}`);
      }
    }
    setMultiDrafts((current) => {
      const next = { ...current };
      for (const path of succeeded) {
        if (next[path]) next[path] = { ...next[path], checked: false };
      }
      return next;
    });
    setPending(false);
    if (failures.length === 0) {
      setFeedback({ type: 'success', message: `已批量添加 ${succeeded.length} 个仓库` });
    } else {
      setFeedback({
        type: succeeded.length > 0 ? 'success' : 'error',
        message: `成功 ${succeeded.length} 个，失败 ${failures.length} 个：${failures.join('；')}`,
      });
    }
  };

  return (
    <>
      {repos.length === 0 ? (
        <p className="settings-hint">暂无受管仓库。</p>
      ) : (
        <ul className="settings-repos">
          {repos.map((repo) => (
            <RepoListItem key={repo.id} repo={repo} onSaved={onSaved} onDeleted={onDeleted} />
          ))}
        </ul>
      )}
      <form className="settings-form" onSubmit={(event) => void submit(event)}>
        <h3>新增本地 Git 仓库</h3>
        <fieldset disabled={pending || inspecting || picking}>
          <div className="settings-fields">
            <label>
              仓库名称
              <input name="repoName" value={nameInput} onChange={(event) => setNameInput(event.target.value)} required />
            </label>
            <div className="settings-wide">
              <div className="settings-path-row">
                <label>
                  本地目录路径
                  <input
                    name="repoPath"
                    value={pathInput}
                    onChange={(event) => setPathInput(event.target.value)}
                    onPaste={handlePathPaste}
                    placeholder={'点击“选择目录…”浏览，或直接粘贴本地目录路径'}
                  />
                </label>
                <button
                  className="btn"
                  type="button"
                  disabled={pending || inspecting || picking}
                  onClick={() => void chooseDirectory()}
                >
                  {picking ? '等待选择目录…' : '选择目录…'}
                </button>
                <button
                  className="btn"
                  type="button"
                  disabled={pending || inspecting || picking}
                  onClick={() => void detect()}
                >
                  {inspecting ? '正在检测…' : '检测目录'}
                </button>
              </div>
            </div>
            {singleEntry && (
              <label>
                默认分支（非必填，不选默认 main）
                <select name="repoBranch" value={singleBranch} onChange={(event) => setSingleBranch(event.target.value)}>
                  <option value="">默认（main）</option>
                  {singleEntry.branches.map((item) => (
                    <option key={item} value={item}>
                      {item}{item === singleEntry.currentBranch ? '（当前）' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {showManualBranch && (
              <label>
                默认分支（非必填，不选默认 main）
                <input
                  name="repoBranchManual"
                  value={manualBranch}
                  onChange={(event) => setManualBranch(event.target.value)}
                  placeholder="main"
                />
              </label>
            )}
            <label className="settings-wide">
              校验命令（可选）
              <input
                name="verifyCommand"
                value={verifyInput}
                onChange={(event) => setVerifyInput(event.target.value)}
                placeholder="npm run build"
              />
            </label>
          </div>
          {inspectionError && <p className="settings-hint" role="alert">{inspectionError}</p>}
          {singleEntry?.alreadyAdded && (
            <p className="settings-hint" role="status">该目录已在受管仓库列表中</p>
          )}
          {inspection && inspection.mode === 'multi' && (
            <div role="group" aria-label="检测到的 Git 项目">
              <p className="settings-hint">检测到 {inspection.repos.length} 个 Git 项目，可勾选批量添加：</p>
              <ul className="settings-repos">
                {inspection.repos.map((entry) => {
                  const draft = multiDrafts[entry.path] ?? { checked: false, name: entry.name, branch: '' };
                  return (
                    <li key={entry.path} data-path={entry.path}>
                      <label>
                        <input
                          type="checkbox"
                          checked={draft.checked}
                          disabled={entry.alreadyAdded}
                          onChange={(event) => updateDraft(entry.path, { checked: event.target.checked })}
                        />
                        {entry.alreadyAdded ? ' 已添加' : ''}
                      </label>
                      <input
                        aria-label={`仓库名：${entry.name}`}
                        value={draft.name}
                        disabled={entry.alreadyAdded}
                        onChange={(event) => updateDraft(entry.path, { name: event.target.value })}
                      />
                      <code>{entry.path}</code>
                      <select
                        aria-label={`默认分支：${entry.name}`}
                        value={draft.branch}
                        disabled={entry.alreadyAdded}
                        onChange={(event) => updateDraft(entry.path, { branch: event.target.value })}
                      >
                        <option value="">默认（main）</option>
                        {entry.branches.map((item) => (
                          <option key={item} value={item}>
                            {item}{item === entry.currentBranch ? '（当前）' : ''}
                          </option>
                        ))}
                      </select>
                    </li>
                  );
                })}
              </ul>
              <div className="settings-actions">
                <button className="btn" type="button" disabled={pending} onClick={() => void batchAdd()}>
                  批量添加所选仓库
                </button>
              </div>
            </div>
          )}
          {inspection && inspection.mode === 'none' && (
            <p className="settings-hint">未检测到 Git 项目，仍可手动填写仓库信息添加</p>
          )}
          <div className="settings-actions">
            <button className="btn primary" type="submit" disabled={pending}>{pending ? '正在添加…' : '添加仓库'}</button>
          </div>
        </fieldset>
        <FeedbackMessage feedback={feedback} />
      </form>
    </>
  );
}
