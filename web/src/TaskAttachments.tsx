import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  attachmentUrl,
  formatFileSize,
  openAttachment,
  taskAttachmentsUrl,
  uploadAttachments,
  type TaskAttachment,
} from './api';

export function AttachmentPicker({ label, disabled, onFiles }: {
  label: string;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <>
      <input
        type="file"
        ref={inputRef}
        hidden
        multiple
        disabled={disabled}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length) onFiles(files);
        }}
      />
      <button className="btn compact" type="button" disabled={disabled} onClick={() => inputRef.current?.click()}>
        {label}
      </button>
    </>
  );
}

export function TaskAttachments({ taskId, locked = false }: { taskId: string; locked?: boolean }) {
  const [attachments, setAttachments] = useState<TaskAttachment[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<'upload' | 'delete' | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setLoadError('');
    try {
      const list = await api<TaskAttachment[]>(taskAttachmentsUrl(taskId), { signal });
      if (!signal?.aborted) setAttachments(list);
    } catch (error) {
      if (!signal?.aborted) setLoadError(error instanceof Error ? error.message : '读取附件失败');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    const request = new AbortController();
    void load(request.signal);
    return () => request.abort();
  }, [load]);

  const upload = async (files: File[]) => {
    setPending('upload');
    setActionError('');
    try {
      const { uploaded, failed } = await uploadAttachments(taskId, files);
      setAttachments((current) => [...current, ...uploaded]);
      setActionError(failed.map(({ file, message }) => `${file.name}：${message}`).join('\n'));
    } finally {
      setPending(null);
    }
  };

  const open = async (attachment: TaskAttachment) => {
    setOpeningId(attachment.id);
    setActionError('');
    try {
      await openAttachment(attachment.id);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '打开附件失败');
    } finally {
      setOpeningId(null);
    }
  };

  const remove = async (attachment: TaskAttachment) => {
    if (!window.confirm(`确定删除附件「${attachment.filename}」？`)) return;
    setPending('delete');
    setActionError('');
    try {
      await api(attachmentUrl(attachment.id), { method: 'DELETE' });
      setAttachments((current) => current.filter((item) => item.id !== attachment.id));
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '删除附件失败');
    } finally {
      setPending(null);
    }
  };

  return (
    <section className="task-attachments" aria-label="需求附件" aria-busy={loading || pending !== null}>
      <div className="attachment-toolbar">
        <span>需求附件{attachments.length > 0 ? `（${attachments.length}）` : ''}</span>
        <AttachmentPicker
          label={pending === 'upload' ? '上传中…' : '补充上传'}
          disabled={locked || loading || pending !== null}
          onFiles={(files) => void upload(files)}
        />
      </div>
      {locked && <p className="attachment-hint">本版附件已锁定，重置方案后可变更。</p>}
      {loading && <p className="attachment-hint" role="status">正在读取附件…</p>}
      {loadError && (
        <div className="attachment-toolbar">
          <p className="action-feedback error" role="alert">读取附件失败：{loadError}</p>
          <button className="btn compact" type="button" disabled={pending !== null} onClick={() => void load()}>重试</button>
        </div>
      )}
      {!loading && !loadError && attachments.length === 0 && <p className="attachment-hint">暂无附件</p>}
      {attachments.length > 0 && (
        <ul className="attachment-list">
          {attachments.map((attachment) => {
            const url = attachmentUrl(attachment.id);
            return (
              <li className="attachment-row" key={attachment.id}>
                {attachment.mimeType.startsWith('image/') && (
                  <img className="attachment-thumbnail" src={url} alt={attachment.filename} loading="lazy" />
                )}
                <span className="attachment-name">{attachment.filename}</span>
                <span className="attachment-size">{formatFileSize(attachment.size)}</span>
                <div className="attachment-actions">
                  <button
                    className="btn compact"
                    type="button"
                    disabled={loading || pending !== null || openingId === attachment.id}
                    aria-label={`查看 ${attachment.filename}`}
                    onClick={() => void open(attachment)}
                  >
                    {openingId === attachment.id ? '打开中…' : '查看'}
                  </button>
                  <a className="attachment-download" href={url} download={attachment.filename} aria-label={`下载 ${attachment.filename}`}>
                    下载
                  </a>
                  <button
                    className="btn compact"
                    type="button"
                    disabled={locked || loading || pending !== null}
                    aria-label={`删除 ${attachment.filename}`}
                    onClick={() => void remove(attachment)}
                  >
                    删除
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {actionError && <p className="action-feedback error attachment-error" role="alert">{actionError}</p>}
    </section>
  );
}
