import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api';
import type { SiyuanGroup, SiyuanGroupsResponse, SiyuanTestResult } from '../api';
import { FeedbackMessage, failure, field, type Feedback } from './shared';

type SiyuanConfig = Partial<Record<'siyuanUrl' | 'siyuanToken' | 'siyuanGroups', string>>;

export interface SiyuanSettingsProps {
  onSiyuanGroupsSaved?: (groups: SiyuanGroup[]) => void;
}

/** 解析并校验设置中的有序思源分组。 */
function parseSiyuanGroups(json: string | undefined): { groups: SiyuanGroup[]; invalid: boolean } {
  if (!json?.trim()) return { groups: [], invalid: false };
  let values: unknown;
  try {
    values = JSON.parse(json);
  } catch {
    return { groups: [], invalid: true };
  }
  if (!Array.isArray(values)) return { groups: [], invalid: true };
  const groups: SiyuanGroup[] = [];
  const ids = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'object' || item === null) return { groups: [], invalid: true };
    const { id, name } = item as Record<string, unknown>;
    if (typeof id !== 'string' || typeof name !== 'string') return { groups: [], invalid: true };
    const notebookId = id.trim();
    if (!notebookId || ids.has(notebookId)) return { groups: [], invalid: true };
    ids.add(notebookId);
    groups.push({ id: notebookId, name });
  }
  return { groups, invalid: false };
}

export function SiyuanSettings({ onSiyuanGroupsSaved }: SiyuanSettingsProps) {
  const [settings, setSettings] = useState<SiyuanConfig | null>(null);
  const [loadError, setLoadError] = useState<Feedback | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [pending, setPending] = useState<'discover' | 'save' | 'test' | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // 当前勾选的笔记本分组（有序，保存时按此顺序写入 siyuanGroups）。
  const [groups, setGroups] = useState<SiyuanGroup[]>([]);
  // 尚未显式读取时为 null。
  const [candidates, setCandidates] = useState<SiyuanGroup[] | null>(null);
  const [groupsInvalid, setGroupsInvalid] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api<SiyuanConfig>('/api/settings', { signal: controller.signal })
      .then((config) => {
        if (controller.signal.aborted) return;
        setSettings(config);
        const parsed = parseSiyuanGroups(config.siyuanGroups);
        setGroups(parsed.groups);
        setGroupsInvalid(parsed.invalid);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoadError(failure(error, '读取思源配置失败'));
      });
    return () => controller.abort();
  }, [loadAttempt]);

  const toggleGroup = (group: SiyuanGroup, checked: boolean) => {
    setGroups((current) =>
      checked ? [...current, group] : current.filter((item) => item.id !== group.id));
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
    const config = { siyuanUrl: field(data, 'siyuanUrl'), siyuanToken: field(data, 'siyuanToken') };
    setPending(action === 'discover' ? 'discover' : action === 'test' ? 'test' : 'save');
    setFeedback(null);
    try {
      if (action === 'discover') {
        const discovered = await api<SiyuanGroupsResponse>('/api/siyuan/groups/discover', {
          method: 'POST',
          body: JSON.stringify(config),
        });
        setCandidates(discovered.groups);
        setFeedback({ type: 'success', message: `已从思源导入 ${discovered.groups.length} 个打开的笔记本，请勾选后保存` });
        return;
      }
      if (action === 'test') {
        const connection = await api<SiyuanTestResult>('/api/siyuan/test', {
          method: 'POST',
          body: JSON.stringify(config),
        });
        const openGroups = connection.notebooks.filter((item) => !item.closed).map(({ id, name }) => ({ id, name }));
        setCandidates(openGroups);
        setFeedback({ type: 'success', message: `连接成功，已打开的笔记本共 ${openGroups.length} 个` });
        return;
      }
      await api<SiyuanConfig>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          ...config,
          siyuanGroups: JSON.stringify(groups),
        }),
      });
    } catch (error) {
      const fallback = action === 'discover'
        ? '从思源导入分组失败'
        : action === 'test' ? '思源连接测试失败' : '保存思源配置失败';
      setFeedback(failure(error, fallback));
      return;
    } finally {
      setPending(null);
    }
    setGroupsInvalid(false);
    setFeedback({ type: 'success', message: `思源配置已保存，共 ${groups.length} 个笔记本分组` });
    onSiyuanGroupsSaved?.(groups);
  };

  if (!settings) {
    return loadError ? (
      <>
        <FeedbackMessage feedback={loadError} />
        <button className="btn" type="button" onClick={() => {
          setLoadError(null);
          setLoadAttempt((attempt) => attempt + 1);
        }}>重试读取配置</button>
      </>
    ) : <p className="settings-hint" role="status">正在读取思源配置…</p>;
  }

  const openNotebooks = candidates ?? [];
  const nameCounts = new Map<string, number>();
  for (const item of openNotebooks) nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1);
  // 用已打开的候选判断可见性，已关闭或删除的已选分组仍保留在列表和保存顺序中。
  const notebookIds = new Set(openNotebooks.map((item) => item.id));
  const selectedIds = new Set(groups.map((group) => group.id));
  const missingGroups = groups.filter((group) => !notebookIds.has(group.id));

  return (
    <form className="settings-form" onSubmit={(event) => void submit(event)} onChange={() => setFeedback(null)}>
      <fieldset disabled={pending !== null}>
        <div className="settings-fields">
          <label className="settings-wide">
            本机 API 地址
            <input name="siyuanUrl" type="url" defaultValue={settings.siyuanUrl} placeholder="http://127.0.0.1:6806" />
          </label>
          <label className="settings-wide">
            API Token
            <input name="siyuanToken" type="password" autoComplete="off" defaultValue={settings.siyuanToken} />
          </label>
        </div>
        <div role="group" aria-labelledby="settings-siyuan-groups">
          <p id="settings-siyuan-groups" className="settings-hint">笔记本分组（可多选，按勾选顺序保存）</p>
          {openNotebooks.length > 0 || missingGroups.length > 0 ? (
            <ul className="settings-repos">
              {openNotebooks.map((item) => (
                <li key={item.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={selectedIds.has(item.id)}
                      onChange={(event) => toggleGroup({ id: item.id, name: item.name }, event.target.checked)}
                    />
                    {` ${item.name}`}
                    {(nameCounts.get(item.name) ?? 0) > 1 ? `（ID：${item.id}）` : ''}
                  </label>
                </li>
              ))}
              {missingGroups.map((group) => (
                <li key={group.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked
                      onChange={(event) => toggleGroup(group, event.target.checked)}
                    />
                    {` ${group.name}（ID：${group.id}）`}
                  </label>
                  {candidates !== null && <span>未找到</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="settings-hint">{candidates === null
              ? '尚未加载笔记本列表，点击「从思源导入分组」或「测试连接」后勾选要同步的笔记本。'
              : '暂无可显示的笔记本。'}</p>
          )}
          {groupsInvalid && (
            <p className="settings-hint" role="alert">已保存的分组配置格式无效，已按空分组处理，请重新勾选并保存。</p>
          )}
          <p className="settings-hint">已选 {groups.length} 个笔记本（思源侧若删除，本地继续保留，同步时自动新建）。</p>
        </div>
        <div className="settings-actions">
          <button className="btn primary" type="submit" value="save">
            {pending === 'save' ? '正在保存…' : '保存配置'}
          </button>
          <button className="btn" type="submit" value="discover">
            {pending === 'discover' ? '正在导入…' : '从思源导入分组'}
          </button>
          <button className="btn" type="submit" value="test">{pending === 'test' ? '正在测试…' : '测试连接'}</button>
        </div>
      </fieldset>
      <FeedbackMessage feedback={feedback} />
    </form>
  );
}
