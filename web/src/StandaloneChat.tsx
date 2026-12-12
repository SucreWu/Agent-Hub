import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ApiError, createIdempotencyKey, formatFileSize, REASONING_EFFORT_LABELS,
  type CliModelCatalog, type ModelConfig, type WorkerProfile,
} from './api';
import { HubIcon } from './HubIcon';
import { ModelControls, modelEfforts } from './ModelControls';
import * as chat from './standaloneChatApi';
import type {
  Attachment, Page, SendSteerInput, SendTurnInput, Session, SteerCapability, Turn, TurnEvent, TurnSteer,
} from './standaloneChatApi';

const engineLabels = { codex: 'Codex', kimi: 'Kimi', agy: 'Agy', custom: '自定义' };
const statusLabels: Record<Turn['status'], string> = {
  queued: '排队中', running: '运行中', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断',
};
const steerLabels: Record<SteerCapability, string> = {
  ready: '可追加到本轮', starting: '等待 CLI 轮次就绪', queue_only: '当前 CLI 仅支持排队发送', ending: '当前轮次即将结束',
};
const receiptLabels: Record<TurnSteer['status'], string> = {
  accepted: '已交给 CLI', sending: '送达待确认', unknown: '送达待确认', rejected: '追加失败',
};
const workerStatus: Record<string, string> = {
  DISABLED: '已禁用', AUTH_EXPIRED: '认证已过期', RATE_LIMITED: '暂时限流', COOLDOWN: '冷却中',
};
const sessionKey = 'agent-hub.chat.session';
const rasterTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);
const dateTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

interface DraftFile {
  id: string;
  file: File;
  status: 'uploading' | 'ready' | 'failed' | 'removing';
  attachment?: Attachment;
  error?: string;
}

interface Draft {
  message: string;
  config: ModelConfig;
  trusted: boolean;
  files: DraftFile[];
  submission?: SendTurnInput;
  sending?: 'queue' | 'steer';
  received?: Turn;
  receivedSteer?: TurnSteer;
  steerAttempt?: { turnId: string; input: SendSteerInput };
  feedback?: string;
  error?: string;
}

type ChangeDraft = (change: (current: Draft) => Draft) => void;
const emptyDraft: Draft = { message: '', config: { model: '', reasoningEffort: '' }, trusted: false, files: [] };

interface TimelineTurn {
  turn: Turn;
  delta: string;
  notices: TurnEvent<'progress' | 'diagnostic'>[];
}

function timelineTurn(turn: Turn): TimelineTurn {
  return { turn, delta: '', notices: [] };
}

function applyEvent(current: TimelineTurn, event: TurnEvent): TimelineTurn {
  const { turn } = current;
  switch (event.kind) {
    case 'state':
      if (!isActive(turn) || event.seq < turn.lastSeq) return current;
      return { ...current, turn: {
        ...turn, status: event.data.status, steerCapability: event.data.steer, lastSeq: event.seq,
      } };
    case 'assistantDelta':
      return { ...current, delta: current.delta + event.data.text };
    case 'progress':
    case 'diagnostic':
      return { ...current, notices: [...current.notices, event] };
    case 'done':
      return { ...current, turn: { ...turn, ...event.data, lastSeq: event.seq } };
  }
}

function isActive(turn: Turn) {
  return turn.status === 'queued' || turn.status === 'running';
}

function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.name !== 'AbortError' ? error.message : fallback;
}

function workerReason(worker?: WorkerProfile) {
  if (!worker) return '原 CLI 实例已移除';
  if (worker.engine === 'custom') return '该引擎不支持独立聊天';
  if (worker.status !== 'AVAILABLE') return workerStatus[worker.status] ?? '实例当前不可用';
  if (worker.engine !== 'codex' && /\.(?:cmd|bat)$/i.test(worker.commandPath)) return '需要配置可直接执行的程序';
  return '';
}

function storedSession() {
  try {
    return window.sessionStorage.getItem(sessionKey) ?? '';
  } catch {
    return '';
  }
}

function rememberSession(id: string) {
  try {
    window.sessionStorage.setItem(sessionKey, id);
  } catch {
    // 浏览器禁用存储时仍可在当前页面切换会话。
  }
}

function AttachmentView({ attachment }: { attachment: Attachment }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  return (
    <div className="sc-attachment">
      {rasterTypes.has(attachment.mimeType) && (previewFailed ? <small>图片预览不可用</small> :
        <img src={chat.attachmentUrl(attachment, true)} alt={`预览 ${attachment.filename}`} loading="lazy"
          onError={() => setPreviewFailed(true)} />)}
      <a href={chat.attachmentUrl(attachment)} download={attachment.filename} title={`下载 ${attachment.filename}`}>
        {attachment.filename}
      </a>
      <small>{formatFileSize(attachment.size)}</small>
    </div>
  );
}

function TurnView({ item, engine, queuePosition, stopping, onStop }: {
  item: TimelineTurn;
  engine: string;
  queuePosition?: number;
  stopping: boolean;
  onStop: (turnId: string) => void;
}) {
  const { turn, delta, notices } = item;
  const text = turn.finalText ?? delta;
  return (
    <article className="sc-turn">
      <div className="sc-user-message">
        <div className="sc-message-meta">
          <strong>你</strong><time dateTime={turn.createdAt}>{dateTime.format(new Date(turn.createdAt))}</time>
          {turn.model && <span>{turn.model}</span>}
          {turn.reasoningEffort && <span>{REASONING_EFFORT_LABELS[turn.reasoningEffort]}</span>}
        </div>
        {turn.message && <div className="sc-message-text">{turn.message}</div>}
        {turn.attachments.length > 0 && <div className="sc-attachments">
          {turn.attachments.map((attachment) => <AttachmentView key={attachment.id} attachment={attachment} />)}
        </div>}
      </div>
      {!!turn.steers?.length && <section className="sc-steers" aria-label="本轮追加">
        <strong>本轮追加</strong>
        <ul>
          {turn.steers.map((steer) => <li className="sc-steer-item" key={steer.id}>
            {steer.message && <div className="sc-message-text">{steer.message}</div>}
            {steer.attachments.length > 0 && <div className="sc-attachments">
              {steer.attachments.map((attachment) => <AttachmentView key={attachment.id} attachment={attachment} />)}
            </div>}
            <small className={steer.status === 'rejected' ? 'sc-error' : 'sc-muted'}>
              {receiptLabels[steer.status]}{steer.publicError && `：${steer.publicError}`}
            </small>
          </li>)}
        </ul>
      </section>}
      <div className="sc-reply">
        <div className="sc-message-meta">
          <HubIcon name="terminal" /><strong>{engine}</strong>
          <span className="sc-turn-status" data-status={turn.status}>
            {queuePosition === undefined ? statusLabels[turn.status] : `排队中 · 第 ${queuePosition} 位`}
          </span>
          {queuePosition !== undefined && <button type="button" className="btn compact" disabled={stopping}
            onClick={() => onStop(turn.id)}>{stopping ? '正在取消…' : '取消排队'}</button>}
        </div>
        {text && <div className="sc-message-text sc-reply-text">{text}</div>}
        {turn.status === 'completed' && !text && <p className="sc-muted">本轮没有正文输出。</p>}
        {turn.publicError && <p className="sc-error">{turn.publicError}</p>}
        {turn.truncated && <p className="sc-muted">本轮输出达到存储上限，部分内容已截断。</p>}
        {notices.length > 0 && (
          <details className="sc-progress">
            <summary>工具进度与公开诊断 · {notices.length}</summary>
            <ol>{notices.map(({ seq, kind, data }) => (
              <li key={seq}><span>{kind === 'progress' ? '工具' : '诊断'}</span>{data.message}</li>
            ))}</ol>
          </details>
        )}
      </div>
    </article>
  );
}

function ChatThread({
  sessionId, worker, catalog, draft, changeDraft, onSession,
}: {
  sessionId: string;
  worker?: WorkerProfile;
  catalog: CliModelCatalog | null;
  draft: Draft;
  changeDraft: ChangeDraft;
  onSession: (session: Session) => void;
}) {
  const [turns, setTurns] = useState<TimelineTurn[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [readingOlder, setReadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [olderError, setOlderError] = useState('');
  const [streamState, setStreamState] = useState<'idle' | 'reconnecting' | 'failed'>('idle');
  const [stopping, setStopping] = useState<Set<string>>(() => new Set());
  const [stopError, setStopError] = useState('');
  const [enterMode, setEnterMode] = useState<'queue' | 'steer'>('queue');
  const posting = useRef(false);
  const timeline = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const atBottom = useRef(true);
  const prependHeight = useRef<number | null>(null);
  const activeItem = turns.find(({ turn }) => isActive(turn));
  const runningTurn = turns.find(({ turn }) => turn.status === 'running')?.turn;
  const queuedTurns = turns.filter(({ turn }) => turn.status === 'queued').map(({ turn }) => turn);
  const queuePositions = new Map(queuedTurns.map(({ id }, index) => [id, index + 1]));
  // 没有活动轮次时，仍支持补读最新历史轮次的公开进度。
  const streamTurnId = activeItem?.turn.id ?? turns.at(-1)?.turn.id;
  const [showBottom, setShowBottom] = useState(false);
  const submissionId = draft.submission?.requestId;
  const accepted = Boolean(submissionId && turns.some(({ turn }) => turn.requestId === submissionId));

  useEffect(() => {
    const request = new AbortController();
    void chat.readSession(sessionId, request.signal).then(({ session, turns: page }) => {
      if (request.signal.aborted) return;
      onSession(session);
      setTurns([...page.items].reverse().map(timelineTurn));
      setNextCursor(page.nextCursor);
    }).catch((error: unknown) => {
      if (!request.signal.aborted) setHistoryError(errorText(error, '读取会话失败'));
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false);
    });
    return () => {
      request.abort();
      historyRequest.current?.abort();
    };
  }, [sessionId, revision, onSession]);

  useEffect(() => {
    if (accepted && !draft.sending) changeDraft((current) => current.submission?.requestId === submissionId ? emptyDraft : current);
  }, [accepted, changeDraft, draft.sending, submissionId]);

  useEffect(() => {
    const received = draft.received;
    if (!received || loading) return;
    setStopError('');
    setTurns((current) => current.some(({ turn }) => turn.id === received.id) ? current : [...current, timelineTurn(received)]);
    changeDraft((current) => current.received?.id === received.id ? { ...current, received: undefined } : current);
  }, [changeDraft, draft.received, loading]);

  useEffect(() => {
    const steer = draft.receivedSteer;
    if (!steer || loading || historyError) return;
    setTurns((current) => current.map((item) => {
      if (item.turn.id !== steer.turnId) return item;
      const steers = item.turn.steers ?? [];
      const previous = steers.find(({ id }) => id === steer.id);
      if (previous && previous.updatedAt >= steer.updatedAt) return item;
      return { ...item, turn: { ...item.turn, steers: previous
        ? steers.map((entry) => entry.id === steer.id ? steer : entry) : [...steers, steer] } };
    }));
    changeDraft((current) => current.receivedSteer?.id === steer.id ? { ...current, receivedSteer: undefined } : current);
  }, [changeDraft, draft.receivedSteer, historyError, loading]);

  useEffect(() => {
    if (!streamTurnId || loading || historyError) return;
    const request = new AbortController();
    let cursor = 0;
    let finished = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let retryMs = 400;
    setStreamState('idle');

    const listen = async () => {
      try {
        await chat.readTurnEvents(sessionId, streamTurnId, cursor, request.signal, () => {
          if (!request.signal.aborted) setStreamState('idle');
        }, (event) => {
          if (request.signal.aborted) return true;
          if (event.sessionId !== sessionId || event.turnId !== streamTurnId || event.seq <= cursor) return false;
          if (event.seq !== cursor + 1) throw new Error('聊天事件序号不连续');
          cursor = event.seq;
          retryMs = 400;
          setTurns((current) => current.map((item) => item.turn.id === streamTurnId ? applyEvent(item, event) : item));
          finished = event.kind === 'done';
          if (finished) setStreamState('idle');
          return finished;
        });
      } catch (error) {
        if (request.signal.aborted) return;
        if (error instanceof ApiError && [400, 403, 404].includes(error.status)) {
          setStreamState('failed');
          return;
        }
      }
      if (finished || request.signal.aborted) return;
      setStreamState('reconnecting');
      retry = setTimeout(() => void listen(), retryMs);
      retryMs = Math.min(retryMs * 2, 5000);
    };

    void listen();
    return () => {
      request.abort();
      clearTimeout(retry);
    };
  }, [sessionId, streamTurnId, loading, historyError, revision]);

  useLayoutEffect(() => {
    const node = timeline.current;
    if (!node) return;
    if (prependHeight.current !== null) {
      node.scrollTop += node.scrollHeight - prependHeight.current;
      prependHeight.current = null;
    } else if (atBottom.current) {
      node.scrollTop = node.scrollHeight;
    }
  }, [turns]);

  const older = async () => {
    if (!nextCursor || readingOlder) return;
    const request = historyRequest.current = new AbortController();
    setReadingOlder(true);
    setOlderError('');
    try {
      const { turns: page } = await chat.readSession(sessionId, request.signal, nextCursor);
      if (request.signal.aborted) return;
      prependHeight.current = timeline.current?.scrollHeight ?? null;
      setTurns((current) => [...[...page.items].reverse().map(timelineTurn), ...current]);
      setNextCursor(page.nextCursor);
    } catch (error) {
      if (!request.signal.aborted) setOlderError(errorText(error, '读取更早消息失败'));
    } finally {
      if (!request.signal.aborted) setReadingOlder(false);
    }
  };

  const patchFile = (id: string, changes: Partial<DraftFile>) => {
    changeDraft((current) => ({
      ...current, files: current.files.map((file) => file.id === id ? { ...file, ...changes } : file),
    }));
  };

  const upload = async ({ id, file }: DraftFile) => {
    patchFile(id, { status: 'uploading', error: undefined });
    try {
      const attachment = await chat.uploadAttachment(sessionId, file);
      patchFile(id, { status: 'ready', attachment });
    } catch (error) {
      patchFile(id, { status: 'failed', error: errorText(error, '上传失败') });
    }
  };

  const addFiles = (files: FileList) => {
    if (!canEdit || files.length === 0) return;
    const items: DraftFile[] = Array.from(files, (file) => ({ id: createIdempotencyKey(), file, status: 'uploading' }));
    changeDraft((current) => ({ ...current, files: [...current.files, ...items] }));
    for (const item of items) void upload(item);
  };

  const remove = async ({ id, attachment }: DraftFile) => {
    try {
      if (attachment) {
        patchFile(id, { status: 'removing', error: undefined });
        await chat.removeAttachment(attachment);
      }
      changeDraft((current) => ({ ...current, files: current.files.filter((file) => file.id !== id) }));
    } catch (error) {
      patchFile(id, { status: 'ready', error: errorText(error, '移除失败') });
    }
  };

  const reason = workerReason(worker);
  const busy = Boolean(activeItem);
  const canEdit = !loading && !historyError && !reason && !draft.submission && !draft.sending;
  const rules = worker && modelEfforts(worker.engine, catalog, draft.config.model.trim() || worker.model);
  const effectiveEffort = draft.config.reasoningEffort || worker?.reasoningEffort;
  const invalidEffort = Boolean(rules && rules.fixed === undefined && effectiveEffort && !rules.options.includes(effectiveEffort));
  const invalidModel = /[\x00-\x1f\x7f]/.test(draft.config.model);
  const needsTrust = worker?.engine === 'kimi' && !draft.trusted;
  const draftReady = Boolean(draft.message.trim() || draft.files.length) && draft.files.every((file) => file.status === 'ready');
  const canQueue = canEdit && draftReady && !needsTrust && !invalidEffort && !invalidModel;
  const canSend = !loading && !accepted && !draft.sending && !draft.received && !draft.receivedSteer &&
    (Boolean(draft.submission) || canQueue);
  const canSteer = canEdit && draftReady && !draft.received && !draft.receivedSteer && runningTurn?.steerCapability === 'ready';
  const enterDelivery = canSteer ? enterMode : 'queue';
  const stopTarget = runningTurn ?? activeItem?.turn;
  const messageInput = (): SendSteerInput => ({
    requestId: createIdempotencyKey(),
    message: draft.message,
    attachmentIds: draft.files.flatMap(({ attachment }) => attachment ? [attachment.id] : []),
  });

  const send = async () => {
    if (!canSend || posting.current) return;
    const input = draft.submission ?? {
      ...messageInput(),
      ...(draft.config.model.trim() && { model: draft.config.model.trim() }),
      ...(rules?.fixed === undefined && draft.config.reasoningEffort && { reasoningEffort: draft.config.reasoningEffort }),
      ...(worker?.engine === 'kimi' && draft.trusted && { kimiLocalTrustConfirmed: true }),
    };
    posting.current = true;
    changeDraft((current) => ({ ...current, submission: input, sending: 'queue', error: undefined, feedback: undefined }));
    try {
      const turn = await chat.sendTurn(sessionId, input);
      changeDraft(() => ({ ...emptyDraft, received: turn }));
    } catch (error) {
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
      changeDraft((current) => ({
        ...current, sending: undefined, submission: rejected ? undefined : input,
        error: rejected ? error.message : '发送结果未确认。请重试同一次发送。',
      }));
    } finally {
      posting.current = false;
    }
  };

  const steer = async () => {
    if (!canSteer || !runningTurn || posting.current) return;
    const turnId = runningTurn.id;
    const input = messageInput();
    const previous = draft.steerAttempt;
    if (previous?.turnId === turnId && previous.input.message === input.message &&
      previous.input.attachmentIds.length === input.attachmentIds.length &&
      previous.input.attachmentIds.every((id, index) => id === input.attachmentIds[index])) {
      input.requestId = previous.input.requestId;
    }
    const fail = (error: string, reupload: boolean, receipt?: TurnSteer, retry = false) => changeDraft((current) => ({
      ...current, sending: undefined, error, receivedSteer: receipt, steerAttempt: retry ? { turnId, input } : undefined,
      files: reupload ? current.files.map((file) => ({
        ...file, status: 'failed', attachment: undefined, error: '请重新上传后再发送',
      })) : current.files,
    }));

    posting.current = true;
    changeDraft((current) => ({ ...current, sending: 'steer', error: undefined, feedback: undefined }));
    try {
      const receipt = await chat.steerTurn(sessionId, turnId, input);
      if (receipt.status === 'rejected') {
        fail(`追加失败${receipt.publicError ? `：${receipt.publicError}` : ''}`, true, receipt);
      } else {
        changeDraft(() => ({ ...emptyDraft, receivedSteer: receipt, feedback: receiptLabels[receipt.status] }));
      }
    } catch (error) {
      const reupload = error instanceof ApiError && (error.code === 'STEER_REJECTED' ||
        (error.status === 409 && error.message.includes('聊天附件') && error.message.includes('已发送')));
      const uncertain = !(error instanceof ApiError) || error.status === 408 || error.status >= 500;
      fail(uncertain ? '追加结果未确认。可重试同一次追加。' : `追加失败：${errorText(error, '请稍后重试')}`,
        reupload, undefined, uncertain);
    } finally {
      posting.current = false;
    }
  };

  const stop = async (turnId: string) => {
    if (stopping.has(turnId)) return;
    setStopping((current) => new Set(current).add(turnId));
    setStopError('');
    try {
      const turn = await chat.stopTurn(sessionId, turnId);
      setTurns((current) => current.map((item) => item.turn.id === turnId
        ? { ...item, turn: { ...item.turn, ...turn, steers: turn.steers ?? item.turn.steers } } : item));
    } catch (error) {
      setStopError(errorText(error, '停止失败'));
    } finally {
      setStopping((current) => {
        const next = new Set(current);
        next.delete(turnId);
        return next;
      });
    }
  };

  const reload = () => {
    setLoading(true);
    setReadingOlder(false);
    setHistoryError('');
    setOlderError('');
    setRevision((value) => value + 1);
  };
  const jumpToBottom = () => {
    atBottom.current = true;
    setShowBottom(false);
    if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  };
  const engine = worker ? engineLabels[worker.engine] : 'CLI';

  return (
    <>
      <div className="sc-timeline-wrap">
        <div ref={timeline} className="sc-timeline" role="region" aria-label="消息时间线" tabIndex={0}
          onScroll={(event) => {
            const node = event.currentTarget;
            atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
            setShowBottom(!atBottom.current);
          }}>
          <div className="sc-content">
            {nextCursor && <button type="button" className="btn compact sc-older" disabled={readingOlder}
              onClick={() => void older()}>{readingOlder ? '正在读取' : '读取更早消息'}</button>}
            {olderError && <p className="sc-error" role="alert">{olderError}</p>}
            {loading && <p className="sc-empty">正在读取会话…</p>}
            {historyError && <div className="sc-empty sc-error" role="alert">
              {historyError} <button type="button" className="btn compact" onClick={reload}>重新读取</button>
            </div>}
            {!loading && !historyError && turns.length === 0 && <p className="sc-empty">发送文字或附件，开始与 {engine} 对话。</p>}
            {turns.map((item) => <TurnView key={item.turn.id} item={item} engine={engine}
              queuePosition={queuePositions.get(item.turn.id)} stopping={stopping.has(item.turn.id)} onStop={(id) => void stop(id)} />)}
          </div>
        </div>
        {showBottom && <button className="btn compact sc-jump" type="button" onClick={jumpToBottom}>跳到最新消息 ↓</button>}
      </div>
      <div className="sc-composer-area">
        <form aria-label="聊天输入区" className="sc-composer" onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = canEdit ? 'copy' : 'none';
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            addFiles(event.dataTransfer.files);
          }}>
          {(streamState !== 'idle' || busy || stopping.size > 0) && <div className="sc-live" role="status">
            {runningTurn && <span>{steerLabels[runningTurn.steerCapability ?? 'starting']}</span>}
            {queuedTurns.length > 0 && <span>{queuedTurns.length} 条排队</span>}
            {streamState === 'reconnecting' && <span>连接中断，正在补读聊天输出…</span>}
            {streamState === 'failed' && <>
              <span>无法读取聊天事件。</span><button type="button" className="btn compact" onClick={reload}>重新连接</button>
            </>}
            {stopping.size > 0 && <span>正在停止…</span>}
          </div>}
          {reason && <p className="sc-error">{reason}，请选择其他 CLI 实例开始会话。</p>}
          {worker && <ModelControls compact restrictEfforts engine={worker.engine} catalog={catalog} {...draft.config}
            inheritedModel={worker.model} inheritedEffort={worker.reasoningEffort} disabled={!canEdit}
            onChange={(config) => changeDraft((current) => ({ ...current, config }))} />}
          {invalidEffort && <p className="sc-error">当前模型不支持所选或工人默认的推理强度，请调整模型或强度。</p>}
          {invalidModel && <p className="sc-error">模型名必须是不含控制字符的单行文本。</p>}
          {worker?.engine === 'kimi' && (
            <label className="sc-trust">
              <input type="checkbox" checked={draft.trusted} disabled={!canEdit}
                onChange={(event) => {
                  const trusted = event.target.checked;
                  changeDraft((current) => ({ ...current, trusted }));
                }} />
              <span>Kimi 使用本机账号权限运行。只读提示是行为约束，进程仍可访问账号可读的本机文件。我确认按本机权限运行本轮。</span>
            </label>
          )}
          {draft.files.length > 0 && <ul className="sc-draft-files" aria-label="草稿附件">
            {draft.files.map((item) => (
              <li key={item.id}>
                {item.attachment ? <AttachmentView attachment={item.attachment} /> : <strong>{item.file.name}</strong>}
                <span className={item.error ? 'sc-error' : 'sc-muted'}>
                  {{ uploading: '上传中', ready: '已上传', failed: '上传失败', removing: '移除中' }[item.status]}
                  {item.error && ` · ${item.error}`}
                </span>
                <div className="sc-file-actions">
                  {item.status === 'failed' && <button className="btn compact" type="button" disabled={!canEdit}
                    onClick={() => void upload(item)}>重试上传</button>}
                  <button className="btn compact" type="button" aria-label={`移除 ${item.file.name}`}
                    disabled={!canEdit || item.status === 'uploading' || item.status === 'removing'}
                    onClick={() => void remove(item)}>移除</button>
                </div>
              </li>
            ))}
          </ul>}
          <textarea aria-label="聊天消息" rows={2} placeholder="输入消息，Enter 发送，Shift+Enter 换行"
            value={draft.message} disabled={!canEdit}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== 'Enter' ||
                event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
              event.preventDefault();
              if (enterDelivery === 'steer') void steer();
              else void send();
            }}
            onPaste={(event) => {
              const { clipboardData } = event;
              if (!canEdit || !clipboardData.files.length) return;
              if (!clipboardData.getData('text/plain')) event.preventDefault();
              addFiles(clipboardData.files);
            }}
            onChange={(event) => {
              const message = event.target.value;
              changeDraft((current) => ({ ...current, message }));
            }} />
          {draft.error && <p className="sc-error" role="alert">{draft.error}</p>}
          {stopError && <p className="sc-error" role="alert">{stopError}</p>}
          {draft.feedback && <p className="sc-delivery-feedback" role="status">{draft.feedback}</p>}
          <div className="sc-composer-actions">
            <input ref={fileInput} type="file" multiple hidden aria-label="选择聊天附件" disabled={!canEdit}
              onChange={(event) => {
                if (event.target.files) addFiles(event.target.files);
                event.target.value = '';
              }} />
            <button type="button" className="btn" disabled={!canEdit} onClick={() => fileInput.current?.click()}>
              <HubIcon name="plus" />添加附件
            </button>
            <div className="sc-send-actions">
              {busy && <select className="sc-enter-mode" aria-label="回车动作" value={enterDelivery} disabled={!canSteer}
                onChange={(event) => setEnterMode(event.target.value === 'steer' ? 'steer' : 'queue')}>
                <option value="queue">回车：排队发送</option>
                <option value="steer">回车：追加到本轮</option>
              </select>}
              {stopTarget && <button type="button" className="btn danger" disabled={stopping.has(stopTarget.id)}
                onClick={() => void stop(stopTarget.id)}>停止</button>}
              {busy && <button type="button" className="btn" disabled={!canSteer} onClick={() => void steer()}>
                {draft.sending === 'steer' ? '追加中…' : '追加到本轮'}
              </button>}
              <button type="submit" className="btn primary" disabled={!canSend}>
                {draft.sending === 'queue' ? '发送中…' : draft.submission ? '重试发送' : busy ? '排队发送' : '发送'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </>
  );
}

export function StandaloneChat({ active, workers, catalog }: {
  active: boolean;
  workers: WorkerProfile[];
  catalog: CliModelCatalog | null;
}) {
  const [selectedId, setSelectedId] = useState(storedSession);
  const [page, setPage] = useState<Page<Session>>({ items: [], nextCursor: null });
  const [selectedSession, setSelectedSession] = useState<Session | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [listLoading, setListLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [listError, setListError] = useState('');
  const [createError, setCreateError] = useState('');
  const [listRevision, setListRevision] = useState(0);
  const listRequest = useRef<AbortController | null>(null);
  const selectSession = (id: string) => {
    setSelectedId(id);
    rememberSession(id);
  };
  const updateSession = useCallback((session: Session) => setSelectedSession(session), []);
  const changeDraft: ChangeDraft = useCallback((change) => {
    setDrafts((current) => ({ ...current, [selectedId]: change(current[selectedId] ?? emptyDraft) }));
  }, [selectedId]);

  const loadList = useCallback(async (before?: string) => {
    listRequest.current?.abort();
    const request = listRequest.current = new AbortController();
    setListLoading(true);
    setListError('');
    try {
      const result = await chat.listSessions(request.signal, before);
      if (!request.signal.aborted) setPage((current) => before ? {
        items: [...current.items, ...result.items.filter(({ id }) => !current.items.some((session) => session.id === id))],
        nextCursor: result.nextCursor,
      } : result);
    } catch (error) {
      if (!request.signal.aborted) setListError(errorText(error, '读取会话列表失败'));
    } finally {
      if (!request.signal.aborted) setListLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadList();
    return () => listRequest.current?.abort();
  }, [active, listRevision, loadList]);

  const create = async (workerId: string) => {
    if (creating || workerReason(workers.find(({ id }) => id === workerId))) return;
    setCreating(true);
    setCreateError('');
    try {
      const session = await chat.createSession(workerId);
      setPage((current) => ({ ...current, items: [session, ...current.items.filter(({ id }) => id !== session.id)] }));
      updateSession(session);
      selectSession(session.id);
      setListRevision((value) => value + 1);
    } catch (error) {
      setCreateError(errorText(error, '新建会话失败'));
    } finally {
      setCreating(false);
    }
  };

  const session = page.items.find(({ id }) => id === selectedId) ??
    (selectedSession?.id === selectedId ? selectedSession : undefined);
  const defaultWorker = workers.find((worker) => !workerReason(worker));
  const worker = workers.find(({ id }) => id === session?.workerId);
  const newWorkerId = worker && !workerReason(worker) ? worker.id : defaultWorker?.id;
  const sessionItems = session && !page.items.some(({ id }) => id === session.id) ? [session, ...page.items] : page.items;

  return (
    <main className="standalone-chat" aria-label="聊天窗口" hidden={!active}>
      <aside className="sc-sidebar" aria-labelledby="sc-sessions-title">
        <div className="sc-sidebar-heading">
          <h2 id="sc-sessions-title">会话</h2>
          <button type="button" className="btn primary compact" disabled={!newWorkerId || creating}
            onClick={() => { if (newWorkerId) void create(newWorkerId); }}><HubIcon name="plus" />新建会话</button>
        </div>
        <div className="sc-session-list">
          {listLoading && sessionItems.length === 0 && <p className="sc-muted">正在读取会话…</p>}
          {listError && <div className="sc-error" role="alert">
            {listError} <button type="button" className="btn compact" onClick={() => setListRevision((value) => value + 1)}>重试</button>
          </div>}
          {!listLoading && !listError && sessionItems.length === 0 && <p className="sc-muted">暂无会话</p>}
          {sessionItems.map((item) => {
            const instance = workers.find(({ id }) => id === item.workerId);
            return (
              <button type="button" className="sc-session" key={item.id} aria-current={item.id === selectedId ? 'true' : undefined}
                disabled={creating} onClick={() => selectSession(item.id)}>
                <HubIcon name="chat" />
                <span><strong>{instance?.name ?? item.workerId}</strong>
                  <small>{instance && `${engineLabels[instance.engine]} · `}{dateTime.format(new Date(item.createdAt))}</small></span>
              </button>
            );
          })}
          {page.nextCursor && <button type="button" className="btn compact" disabled={listLoading}
            onClick={() => void loadList(page.nextCursor ?? undefined)}>更多会话</button>}
        </div>
      </aside>
      <section className="sc-thread" aria-labelledby="sc-thread-title">
        <header className="sc-thread-header">
          <div>
            <h1 id="sc-thread-title">聊天窗口</h1>
            {session && <p className="sc-muted">{worker?.name ?? session.workerId}</p>}
          </div>
          <label className="sc-worker">
            <span>CLI 实例</span>
            <select value={session?.workerId ?? ''} disabled={creating || workers.length === 0}
              onChange={(event) => void create(event.target.value)}>
              <option value="" disabled>选择实例</option>
              {session && !worker && <option value={session.workerId} disabled>{session.workerId} · 已移除</option>}
              {workers.map((instance) => {
                const reason = workerReason(instance);
                return (
                  <option key={instance.id} value={instance.id} disabled={Boolean(reason)}>
                    {instance.name} · {engineLabels[instance.engine]}{reason && ` · ${reason}`}
                  </option>
                );
              })}
            </select>
          </label>
        </header>
        {creating && <p className="sc-thread-notice" role="status">正在新建会话…</p>}
        {createError && <p className="sc-thread-notice sc-error" role="alert">{createError}</p>}
        {active && selectedId ? <ChatThread key={selectedId} sessionId={selectedId} worker={worker} catalog={catalog}
          draft={drafts[selectedId] ?? emptyDraft} changeDraft={changeDraft} onSession={updateSession} /> :
          <div className="sc-start">
            <HubIcon name="terminal" size={28} />
            <p>{defaultWorker ? '选择 CLI 实例或新建会话' : '暂无可用的聊天实例'}</p>
            {!defaultWorker && <small>在设置中添加或启用 Codex、Kimi 或 Agy 实例。</small>}
          </div>}
      </section>
    </main>
  );
}
