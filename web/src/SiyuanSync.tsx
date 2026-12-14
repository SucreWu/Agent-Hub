import { useEffect, useRef, useState } from 'react';
import { api, ApiError, fetchTaskSiyuanDocument, pushTaskSiyuan, type SiyuanDocument, type SiyuanSnapshot } from './api';

type SyncResult =
  | { direction: 'push' | 'pull'; doc: SiyuanDocument }
  | { error: string };

function isConflictError(error: unknown) {
  if (error instanceof ApiError && error.conflictType) {
    return error.conflictType === 'bodyMismatch';
  }
  const message = error instanceof Error ? error.message : '';
  return (error instanceof ApiError && error.status === 409) || message.includes('请先核对');
}

export function SiyuanSync({ taskId, revision, batchPending }: {
  taskId: string;
  revision: number;
  batchPending: boolean;
}) {
  const [pending, setPending] = useState<'push' | 'pull' | null>(null);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [pushConflict, setPushConflict] = useState(false);
  const [snapshot, setSnapshot] = useState<SiyuanSnapshot | null | undefined>(undefined);
  const [snapshotError, setSnapshotError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const busy = useRef(false);

  useEffect(() => {
    let active = true;
    setSnapshotError('');
    void fetchTaskSiyuanDocument(taskId).then((doc) => {
      if (active) setSnapshot(doc);
    }).catch((error: unknown) => {
      if (active) setSnapshotError(error instanceof Error ? error.message : '读取思源快照失败');
    });
    return () => { active = false; };
  }, [taskId, revision, attempt]);

  const sync = async (direction: 'push' | 'pull') => {
    if (busy.current || batchPending) return;
    busy.current = true;
    setPending(direction);
    setResult(null);
    setPushConflict(false);
    const url = `/api/tasks/${encodeURIComponent(taskId)}/siyuan/${direction}`;
    try {
      const doc = await api<SiyuanDocument>(url, { method: 'POST' });
      setResult({ direction, doc });
      if (direction === 'pull') setAttempt((current) => current + 1);
    } catch (error) {
      setResult({ error: error instanceof Error ? error.message : '思源同步失败' });
      setPushConflict(direction === 'push' && isConflictError(error));
    } finally {
      busy.current = false;
      setPending(null);
    }
  };

  const forcePush = async () => {
    if (busy.current || batchPending) return;
    if (!window.confirm('将用当前本地任务内容覆盖思源远端文档，该操作不可撤销，是否继续？')) return;
    busy.current = true;
    setPending('push');
    setResult(null);
    try {
      const doc = await pushTaskSiyuan(taskId, { force: true });
      setResult({ direction: 'push', doc });
      setPushConflict(false);
    } catch (error) {
      setResult({ error: error instanceof Error ? error.message : '思源同步失败' });
      setPushConflict(isConflictError(error));
    } finally {
      busy.current = false;
      setPending(null);
    }
  };

  return (
    <div className="siyuan-sync">
      <div className="siyuan-actions">
        <button type="button" className="btn" disabled={pending !== null || batchPending} onClick={() => void sync('push')}>
          {pending === 'push' ? '正在推送…' : '推送到思源'}
        </button>
        <button type="button" className="btn" disabled={pending !== null || batchPending} onClick={() => void sync('pull')}>
          {pending === 'pull' ? '正在拉取…' : '从思源拉回'}
        </button>
      </div>
      {result && ('error' in result ? (
        <div className="action-feedback error" role="alert">{result.error}</div>
      ) : (
        <div className="action-feedback success" role="status">
          {result.direction === 'push' ? '已推送到思源' : '已从思源拉取文档'} · {result.doc.path}
        </div>
      ))}
      {result && 'error' in result && pushConflict && (
        <button type="button" className="btn" disabled={pending !== null || batchPending}
          onClick={() => void forcePush()}>
          强制覆盖推送到思源
        </button>
      )}
      <section className="siyuan-preview" aria-label="思源文档快照">
        <h3 className="content-label">思源文档快照</h3>
        {snapshotError && (
          <div>
            <div className="action-feedback error" role="alert">{snapshotError}</div>
            <button type="button" className="btn" onClick={() => setAttempt((current) => current + 1)}>重试读取快照</button>
          </div>
        )}
        {!snapshotError && snapshot === undefined && <div role="status">正在读取快照…</div>}
        {!snapshotError && snapshot === null && <div>暂无已拉取的思源文档。</div>}
        {snapshot && (
          <>
            <div className="siyuan-snapshot-meta">
              <span>{snapshot.path}</span>
              <span>文档 ID：{snapshot.docId}</span>
              <span>拉取时间：<time dateTime={snapshot.pulledAt}>{new Date(snapshot.pulledAt).toLocaleString('zh-CN')}</time></span>
            </div>
            <pre className="pre-box">{snapshot.markdown || '思源文档为空'}</pre>
          </>
        )}
      </section>
    </div>
  );
}
