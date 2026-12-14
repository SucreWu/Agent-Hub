import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent } from 'react';
import {
  api, ApiError, chatAttachmentUrl, createIdempotencyKey, deleteChatAttachment, deleteChatSession, deliverChat,
  formatFileSize, getChatHistory, getChatSessions, getChatSnapshot, uploadChatAttachment,
  type ChatCursor, type ChatSession, type ChatSnapshot, type ChatTurn, type TaskAttachment,
  type CliModelCatalog, type ModelConfig, type TaskMessage, type WorkerProfile,
} from './api';
import { ModelControls } from './ModelControls';
import type { ChatEvent, HubConnection } from './useHubEvents';
import type { ActionBinding, ActionReceipt, ProposalSubtaskInput } from '../../server/src/types';

type SessionMode = 'resume' | 'fresh';

export type ReassignAction = { type: 'reassign_subtask'; subtaskId: string; targetWorkerId: string; instruction?: string };
export type ReassignSource = 'reassign-panel' | `reassign-card:${string}`;

type SupervisorAction = (
  | { type: 'rework_subtask'; subtaskId: string; instruction: string; sessionMode: SessionMode }
  | ReassignAction
  | { type: 'update_proposal'; proposalMarkdown: string; subtasks?: ProposalSubtaskInput[] }
) & { binding?: ActionBinding; receipt?: ActionReceipt };

interface ActionContext {
  task: { id: string; proposalVersion: number; executionRunId?: string | null; updatedAt: string };
  subtasks: { id: string; executionId?: string | null; updatedAt?: string }[];
  actionReceipts?: ActionReceipt[];
}

type ActionSource = number | 'direct' | ReassignSource;
export type ActionFeedback = { sent: true; receipt?: ActionReceipt } | { sent: false; error: string };

type ActiveTurn = NonNullable<ChatSnapshot['activeTurn']>;
type ChatInput = Parameters<typeof deliverChat>[1];
type DraftAttachment = { id: string; file: File } & (
  | { status: 'uploading' }
  | { status: 'ready'; metadata: TaskAttachment }
  | { status: 'failed'; error: string }
);

type Feedback = { text: string; error?: boolean };
type PendingReceipt = { requestId: string; draftVersion: number; files: Set<string> };

interface ChatThread {
  messages: TaskMessage[];
  activeTurn: ActiveTurn | null;
  queue: ChatTurn[];
  synced: boolean;
  historyLoaded: boolean;
  historyError: string;
  draft: string;
  draftVersion: number;
  draftFiles: DraftAttachment[];
  sending: ChatInput['delivery'] | null;
  pendingReceipt: PendingReceipt | null;
  deliveryFeedback: Feedback | null;
  pendingAction: ActionSource | null;
  actionFeedback: Partial<Record<ActionSource, ActionFeedback>>;
  chatSessions: ChatSession[] | null;
  chatSessionsError: string;
  resettingSession: boolean;
  resetSessionError: { workerId: string; message: string } | null;
}

const emptyThread: ChatThread = {
  messages: [],
  activeTurn: null,
  queue: [],
  synced: false,
  historyLoaded: false,
  historyError: '',
  draft: '',
  draftVersion: 0,
  draftFiles: [],
  sending: null,
  pendingReceipt: null,
  deliveryFeedback: null,
  pendingAction: null,
  actionFeedback: {},
  chatSessions: null,
  chatSessionsError: '',
  resettingSession: false,
  resetSessionError: null,
};

function resolvePendingReceipt(thread: ChatThread): ChatThread {
  const receipt = thread.pendingReceipt;
  if (!receipt) return thread;
  const message = thread.messages.find((item) => item.requestId === receipt.requestId && item.deliveryMode === 'steer');
  if (!message) return thread;
  const status = message.deliveryStatus;
  if (status !== 'accepted' && status !== 'rejected' && status !== 'unknown') return thread;
  if (status === 'rejected') {
    return {
      ...thread,
      pendingReceipt: null,
      deliveryFeedback: { text: `追加失败${message.deliveryError ? `：${message.deliveryError}` : ''}`, error: true },
      draftFiles: thread.draftFiles.map((item) => receipt.files.has(item.id)
        ? { id: item.id, file: item.file, status: 'failed', error: '请重新上传后再发送' } : item),
    };
  }
  return {
    ...thread,
    pendingReceipt: null,
    deliveryFeedback: { text: status === 'accepted' ? '已交给 CLI' : '送达待确认' },
    draft: thread.draftVersion === receipt.draftVersion ? '' : thread.draft,
    draftFiles: thread.draftFiles.filter(({ id }) => !receipt.files.has(id)),
  };
}

function mergeMessages(thread: ChatThread, incoming: TaskMessage[]): ChatThread {
  const byId = new Map(thread.messages.map((message) => [message.id, message]));
  const finished = new Set<string>();
  for (const message of incoming) {
    const previous = byId.get(message.id);
    if ((message.deliveryVersion ?? 0) >= (previous?.deliveryVersion ?? 0)) {
      byId.set(message.id, message);
    }
    if (message.role === 'assistant' && message.turnId) finished.add(message.turnId);
  }
  return resolvePendingReceipt({
    ...thread,
    messages: [...byId.values()].sort((a, b) => a.id - b.id),
    activeTurn: thread.activeTurn && finished.has(thread.activeTurn.turnId) ? null : thread.activeTurn,
    queue: thread.queue.filter(({ messageId, version }) => (byId.get(messageId)?.deliveryVersion ?? 0) <= version),
  });
}

function hasFinal(thread: ChatThread, turnId: string) {
  return thread.messages.some((message) => message.role === 'assistant' && message.turnId === turnId);
}

function applyChatEvent(thread: ChatThread, event: ChatEvent): ChatThread {
  const active = thread.activeTurn;
  if (event.type === 'chatDelta') {
    const { turnId, text } = event.payload;
    return active?.turnId === turnId && active.status === 'running'
      ? { ...thread, activeTurn: { ...active, partialText: active.partialText + text } }
      : thread;
  }

  const state = event.payload;
  if (state.delivery === 'steer') return thread;
  let activeTurn = active;
  if (state.status === 'running' && !hasFinal(thread, state.turnId)) {
    activeTurn = { ...state, partialText: active?.turnId === state.turnId ? active.partialText : '' };
  } else if (state.status !== 'queued' && active?.turnId === state.turnId) {
    // 保留最后一段流式内容，直到对应终稿抵达。
    activeTurn = { ...active, ...state, steer: 'ending' };
  }
  const queue = thread.queue.filter(({ turnId }) => turnId !== state.turnId);
  if (state.status === 'queued' && !hasFinal(thread, state.turnId)) queue.push(state);
  return { ...thread, activeTurn, queue };
}

interface ChatStream {
  cursor?: ChatCursor;
  pendingStreamId?: string;
  events: Map<number, ChatEvent>;
  loading?: AbortController;
}

function drainChatEvents(stream: ChatStream) {
  const events: ChatEvent[] = [];
  const cursor = stream.cursor;
  if (!cursor || (stream.pendingStreamId && cursor.streamId !== stream.pendingStreamId)) return events;
  for (const seq of stream.events.keys()) {
    if (seq <= cursor.seq) stream.events.delete(seq);
  }
  let event = stream.events.get(cursor.seq + 1);
  while (event) {
    events.push(event);
    stream.events.delete(++cursor.seq);
    event = stream.events.get(cursor.seq + 1);
  }
  return events;
}

function streamSynced(stream: ChatStream) {
  return Boolean(stream.cursor) && stream.events.size === 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error && !(error instanceof TypeError) ? error.message : '请检查服务连接';
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isProposalSubtask(value: unknown): value is ProposalSubtaskInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { title, prompt, workerId, wave, ownedPaths, maxRetries } = value as Record<string, unknown>;
  return hasText(title) && hasText(prompt) && hasText(workerId) &&
    (wave === undefined || (typeof wave === 'number' && Number.isSafeInteger(wave) && wave >= 1)) &&
    (maxRetries === undefined || (typeof maxRetries === 'number' && Number.isSafeInteger(maxRetries) && maxRetries >= 0)) &&
    (ownedPaths === undefined || (Array.isArray(ownedPaths) && ownedPaths.every(hasText)));
}

function readSupervisorAction(value: unknown): SupervisorAction | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  const { type, subtaskId, targetWorkerId, instruction, proposalMarkdown, subtasks, sessionMode } = value as Record<string, unknown>;
  if (type === 'update_proposal' && hasText(proposalMarkdown)) {
    return Array.isArray(subtasks) && subtasks.length > 0 && subtasks.every(isProposalSubtask)
      ? { type, proposalMarkdown, subtasks } : { type, proposalMarkdown };
  }
  if (!hasText(subtaskId)) return;
  if (type === 'rework_subtask' && hasText(instruction)) {
    return { type, subtaskId: subtaskId.trim(), instruction, sessionMode: sessionMode === 'fresh' ? 'fresh' : 'resume' };
  }
  if (type === 'reassign_subtask' && hasText(targetWorkerId) && (instruction === undefined || typeof instruction === 'string')) {
    return { type, subtaskId: subtaskId.trim(), targetWorkerId: targetWorkerId.trim(), instruction };
  }
}

function splitMessage(message: TaskMessage): { text: string; action?: SupervisorAction } {
  const text = message.content;
  if (message.role !== 'assistant' || message.mode !== 'diagnose' ||
      (message.deliveryStatus && message.deliveryStatus !== 'completed')) return { text };

  const block = text.match(/(?:^|\r?\n)[ \t]*```hub-action[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```\s*$/);
  let action = readSupervisorAction(message.action);
  if (block && (!action || (action.type === 'update_proposal' && !action.subtasks))) {
    try {
      const embedded = readSupervisorAction(JSON.parse(block[1]));
      // 旧服务只返回方案正文，原消息末尾可能仍保留同一方案的完整清单。
      if (!action || (embedded?.type === 'update_proposal' && embedded.proposalMarkdown === action.proposalMarkdown)) {
        action = embedded;
      }
    } catch {
      // 无法解析的历史代码块仍按原文显示。
      return { text, action };
    }
  }
  // 仅使用服务端消息元数据的凭据，历史围栏中的内容只供阅读。
  const metadata = message.action as Partial<Pick<SupervisorAction, 'binding' | 'receipt'>> | undefined;
  if (action && metadata?.binding) action = { ...action, binding: metadata.binding, receipt: metadata.receipt };
  return action ? { text: block ? text.slice(0, block.index).trimEnd() : text, action } : { text };
}

export function useTaskChat(taskId: string, chatActive: boolean, context?: ActionContext | null) {
  const [threads, setThreads] = useState<Record<string, ChatThread>>({});
  const pending = useRef(new Set<string>());
  const manualAttempts = useRef(new Map<string, { signature: string; actionId: string }>());
  const streams = useRef(new Map<string, ChatStream>());
  const uploads = useRef(new Map<string, { removed: boolean }>());
  const attempts = useRef(new Map<string, { signature: string; requestId: string }>());
  const thread = threads[taskId] ?? emptyThread;
  const actionFeedback = { ...thread.actionFeedback };
  const receipts = new Map(context?.actionReceipts?.map((item) => [item.actionId, item]));
  for (const key of Object.keys(actionFeedback) as ActionSource[]) {
    const feedback = actionFeedback[key];
    if (!feedback?.sent || !feedback.receipt) continue;
    const latest = receipts.get(feedback.receipt.actionId);
    if (latest) actionFeedback[key] = latest.status === 'failed' || latest.status === 'interrupted'
      ? { sent: false, error: latest.detail } : { sent: true, receipt: latest };
  }
  const busy = Boolean(thread.sending || thread.pendingReceipt || thread.activeTurn?.status === 'running' || thread.queue.length ||
    thread.pendingAction !== null || thread.resettingSession);
  const lastMessageId = thread.messages.at(-1)?.id;
  const isRunning = thread.activeTurn?.status === 'running';

  const updateThread = useCallback((id: string, update: (thread: ChatThread) => ChatThread) => {
    setThreads((current) => ({ ...current, [id]: update(current[id] ?? emptyThread) }));
  }, []);

  const getStream = useCallback((id: string) => {
    let stream = streams.current.get(id);
    if (!stream) {
      stream = { events: new Map() };
      streams.current.set(id, stream);
    }
    return stream;
  }, []);

  const loadConversation = useCallback(async function load(id: string, force = false, retryGap = true) {
    if (!id) return;
    const stream = getStream(id);
    if (stream.loading && !force) return;
    stream.loading?.abort();
    const controller = new AbortController();
    stream.loading = controller;
    const { signal } = controller;
    updateThread(id, (current) => ({ ...current, synced: false }));

    // 先取快照，再读历史，保证快照中已结束的轮次也能读取对应终稿。
    const snapshotResult = await getChatSnapshot(id, signal).then(
      (snapshot) => ({ snapshot, error: '' }),
      (error: unknown) => ({ snapshot: null, error: `读取实时状态失败：${errorMessage(error)}` }),
    );
    if (signal.aborted) return;
    const historyResult = await getChatHistory(id, signal).then(
      (history) => ({ history, error: '' }),
      (error: unknown) => ({ history: null, error: `读取对话失败：${errorMessage(error)}` }),
    );
    if (signal.aborted) return;
    stream.loading = undefined;

    const { snapshot } = snapshotResult;
    const cursor = stream.cursor;
    const replace = snapshot && (!cursor || cursor.streamId !== snapshot.streamId || snapshot.seq >= cursor.seq);
    if (replace) {
      if (cursor && cursor.streamId !== snapshot.streamId && stream.pendingStreamId === cursor.streamId) {
        stream.events.clear();
        stream.pendingStreamId = undefined;
      }
      stream.cursor = { taskId: id, streamId: snapshot.streamId, seq: snapshot.seq };
    }
    const events = drainChatEvents(stream);
    const synced = Boolean(snapshot) && streamSynced(stream);
    updateThread(id, (current) => {
      let next = current;
      if (replace) {
        const activeTurn = snapshot.activeTurn;
        next = {
          ...next,
          activeTurn: activeTurn && !hasFinal(next, activeTurn.turnId) ? activeTurn : null,
          queue: snapshot.queue,
        };
      }
      if (historyResult.history) next = mergeMessages(next, historyResult.history);
      return {
        ...events.reduce(applyChatEvent, next),
        synced,
        historyLoaded: next.historyLoaded || Boolean(historyResult.history),
        historyError: [snapshotResult.error, historyResult.error].filter(Boolean).join('。'),
      };
    });
    if (snapshot && !synced && retryGap) void load(id, false, false);
  }, [getStream, updateThread]);

  const receiveChatEvent = (event: ChatEvent) => {
    const { taskId: id, streamId, seq } = event.payload;
    if (id !== taskId && !streams.current.has(id)) return;
    const stream = getStream(id);
    if (stream.cursor?.streamId === streamId && seq <= stream.cursor.seq) return;
    if (stream.pendingStreamId !== streamId) {
      stream.events.clear();
      stream.pendingStreamId = streamId;
    }
    stream.events.set(seq, event);
    const events = drainChatEvents(stream);
    const synced = streamSynced(stream) && !stream.loading;
    updateThread(id, (current) => ({ ...events.reduce(applyChatEvent, current), synced }));
    if (!synced && !stream.loading && id === taskId) void loadConversation(id);
  };

  const receiveMessage = useCallback((message: TaskMessage) => {
    updateThread(message.taskId, (current) => mergeMessages(current, [message]));
  }, [updateThread]);

  useEffect(() => {
    if (taskId) void loadConversation(taskId);
  }, [taskId, chatActive, loadConversation]);

  useEffect(() => {
    if (!taskId || !chatActive || isRunning || thread.sending || thread.resettingSession) return;
    const controller = new AbortController();
    void getChatSessions(taskId, controller.signal).then((chatSessions) => {
      if (controller.signal.aborted) return;
      updateThread(taskId, (current) => ({ ...current, chatSessions, chatSessionsError: '' }));
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      updateThread(taskId, (current) => ({
        ...current,
        chatSessions: null,
        chatSessionsError: `读取会话记忆失败：${errorMessage(error)}`,
      }));
    });
    return () => controller.abort();
  }, [taskId, chatActive, lastMessageId, isRunning, thread.sending, thread.resettingSession, updateThread]);

  const uploadFile = async (item: DraftAttachment) => {
    if (uploads.current.has(item.id)) return;
    const upload = { removed: false };
    uploads.current.set(item.id, upload);
    const setFile = (file: DraftAttachment) => updateThread(taskId, (current) => ({
      ...current, draftFiles: current.draftFiles.map((entry) => entry.id === file.id ? file : entry),
    }));
    const { id, file } = item;
    setFile({ id, file, status: 'uploading' });
    try {
      const metadata = await uploadChatAttachment(taskId, file);
      if (upload.removed) {
        // 用户移除后仍可能收到上传成功响应，此时清理服务端草稿。
        await deleteChatAttachment(taskId, metadata.id).catch(() => undefined);
      } else {
        setFile({ id, file, status: 'ready', metadata });
      }
    } catch (error) {
      if (!upload.removed) setFile({ id, file, status: 'failed', error: errorMessage(error) });
    } finally {
      uploads.current.delete(id);
    }
  };

  const addFiles = (files: File[]) => {
    const items = files.map((file): DraftAttachment => ({ id: crypto.randomUUID(), file, status: 'uploading' }));
    updateThread(taskId, (current) => ({ ...current, draftFiles: [...current.draftFiles, ...items] }));
    for (const item of items) void uploadFile(item);
  };

  const removeFile = (item: DraftAttachment) => {
    const upload = uploads.current.get(item.id);
    if (upload) upload.removed = true;
    updateThread(taskId, (current) => ({
      ...current, draftFiles: current.draftFiles.filter(({ id }) => id !== item.id),
    }));
    if (item.status === 'ready') void deleteChatAttachment(taskId, item.metadata.id).catch(() => undefined);
  };

  const editDraft = (draft: string) => updateThread(taskId, (current) => ({
    ...current, draft, draftVersion: current.draftVersion + 1,
  }));

  const sendMessage = async (
    input: Omit<Extract<ChatInput, { delivery: 'queue' }>, 'requestId'> |
      Omit<Extract<ChatInput, { delivery: 'steer' }>, 'requestId'>,
    fromDraft = false,
  ) => {
    if (!taskId || thread.pendingReceipt || pending.current.has(taskId)) return;
    const signature = JSON.stringify([input, fromDraft ? thread.draftVersion : null]);
    const attempt = attempts.current.get(taskId);
    const requestId = attempt?.signature === signature ? attempt.requestId : crypto.randomUUID();
    attempts.current.set(taskId, { signature, requestId });
    const files = new Set(fromDraft ? thread.draftFiles.map(({ id }) => id) : []);
    pending.current.add(taskId);
    updateThread(taskId, (current) => ({ ...current, sending: input.delivery, deliveryFeedback: null }));
    try {
      const reply = await deliverChat(taskId, { ...input, requestId });
      attempts.current.delete(taskId);
      receiveMessage(reply.message);
      if (reply.status === 'sending') {
        updateThread(taskId, (current) => resolvePendingReceipt({
          ...current, pendingReceipt: { requestId, draftVersion: thread.draftVersion, files },
          deliveryFeedback: { text: '送达待确认' },
        }));
        void loadConversation(taskId);
        return;
      }
      const text = input.delivery === 'queue' ? '已提交到咨询队列'
        : reply.status === 'accepted' ? '已交给 CLI'
          : `送达待确认${reply.error ? `：${reply.error}` : ''}`;
      updateThread(taskId, (current) => ({
        ...current,
        draft: fromDraft && current.draftVersion === thread.draftVersion ? '' : current.draft,
        draftFiles: current.draftFiles.filter(({ id }) => !files.has(id)),
        deliveryFeedback: { text },
      }));
    } catch (error) {
      const code = error instanceof ApiError ? error.code : undefined;
      if (error instanceof ApiError && error.status < 500) attempts.current.delete(taskId);
      const expired = code === 'TURN_EXPIRED' || code === 'TURN_TARGET_MISMATCH';
      const message = errorMessage(error);
      const feedback = expired ? message : `${input.delivery === 'queue' ? '排队失败' : '追加失败'}：${message}`;
      const refreshAttachments = code === 'STEER_REJECTED' || message.includes('聊天附件不存在、已失效或已关联消息');
      if (refreshAttachments && code !== 'STEER_REJECTED') {
        thread.draftFiles.forEach((item) => {
          if (files.has(item.id) && item.status === 'ready') {
            void deleteChatAttachment(taskId, item.metadata.id).catch(() => undefined);
          }
        });
      }
      updateThread(taskId, (current) => ({
        ...current,
        deliveryFeedback: { text: feedback, error: true },
        draftFiles: refreshAttachments ? current.draftFiles.map((item) => files.has(item.id)
          ? { id: item.id, file: item.file, status: 'failed', error: '请重新上传后再发送' }
          : item) : current.draftFiles,
      }));
      void loadConversation(taskId);
    } finally {
      pending.current.delete(taskId);
      updateThread(taskId, (current) => ({ ...current, sending: null }));
    }
  };

  const enqueueQuestion = (question: string, workerId: string, subtaskId?: string) =>
    sendMessage({ delivery: 'queue', message: question.trim(), workerId, subtaskId });

  const sendDraft = (delivery: ChatInput['delivery'], workerId: string, override?: Partial<ModelConfig>) => {
    const attachmentIds: string[] = [];
    for (const item of thread.draftFiles) {
      if (item.status !== 'ready') return;
      attachmentIds.push(item.metadata.id);
    }
    const message = thread.draft.trim();
    if (!message && !attachmentIds.length) return;
    if (delivery === 'queue' && workerId) {
      void sendMessage({
        delivery, message, workerId, attachmentIds, model: override?.model?.trim() || undefined,
        reasoningEffort: override?.reasoningEffort || undefined,
      }, true);
    } else if (delivery === 'steer') {
      const turn = thread.activeTurn;
      if (thread.synced && turn?.status === 'running' && turn.steer === 'ready' && turn.workerId) {
        void sendMessage({
          delivery, message, attachmentIds, expectedTurnId: turn.turnId, workerId: turn.workerId, subtaskId: turn.subtaskId,
        }, true);
      }
    }
  };

  const dispatchAction = async (action: SupervisorAction, source: ActionSource) => {
    if (!taskId || busy || pending.current.has(taskId) || (typeof source === 'number' && thread.actionFeedback[source]?.sent) ||
        (action.type === 'update_proposal' && !action.subtasks?.length)) {
      return false;
    }

    pending.current.add(taskId);
    updateThread(taskId, (current) => ({
      ...current,
      pendingAction: source,
      actionFeedback: { ...current.actionFeedback, [source]: undefined },
    }));
    let feedback: ActionFeedback;
    try {
      const { binding: original, receipt: _receipt, ...command } = action;
      let binding = original;
      if (typeof source !== 'number' && command.type !== 'update_proposal') {
        const target = context?.subtasks.find((item) => item.id === command.subtaskId);
        if (!context || context.task.id !== taskId || !target?.executionId || !target.updatedAt || !context.task.executionRunId) {
          throw new Error('缺少当前执行现场，请刷新后重试');
        }
        const { proposalVersion, executionRunId } = context.task;
        const current = { proposalVersion, executionRunId, executionId: target.executionId, revision: target.updatedAt };
        const signature = JSON.stringify([command, current]);
        const prior = manualAttempts.current.get(taskId);
        const actionId = prior?.signature === signature ? prior.actionId : 'manual-' + createIdempotencyKey();
        manualAttempts.current.set(taskId, { signature, actionId });
        binding = { actionId, ...current };
      }
      if (!binding) throw new Error('历史指令没有版本凭据，请重新生成');
      const result = await api<{ ok: true; receipt?: ActionReceipt }>(`/api/tasks/${encodeURIComponent(taskId)}/actions`, {
        method: 'POST',
        body: JSON.stringify({ ...command, binding }),
      });
      manualAttempts.current.delete(taskId);
      feedback = { sent: true, receipt: result.receipt };
    } catch (error) {
      if (error instanceof ApiError) manualAttempts.current.delete(taskId);
      feedback = { sent: false, error: `下发失败：${errorMessage(error)}` };
    } finally {
      pending.current.delete(taskId);
    }
    updateThread(taskId, (current) => ({
      ...current,
      pendingAction: null,
      actionFeedback: { ...current.actionFeedback, [source]: feedback },
    }));
    return feedback.sent;
  };

  const resetSession = async (workerId: string) => {
    if (!taskId || !workerId || busy || pending.current.has(taskId)) return;
    if (!window.confirm(`确定清空工人 ${workerId} 的会话记忆？下次提问将开启新会话。`)) return;

    pending.current.add(taskId);
    updateThread(taskId, (current) => ({ ...current, resettingSession: true, resetSessionError: null }));
    try {
      await deleteChatSession(taskId, workerId);
      updateThread(taskId, (current) => ({
        ...current,
        chatSessions: current.chatSessions?.filter((session) => session.workerId !== workerId) ?? null,
      }));
    } catch (error) {
      updateThread(taskId, (current) => ({
        ...current,
        resetSessionError: { workerId, message: `清空会话记忆失败：${errorMessage(error)}` },
      }));
    } finally {
      pending.current.delete(taskId);
      updateThread(taskId, (current) => ({ ...current, resettingSession: false }));
    }
  };

  return {
    thread: { ...thread, actionFeedback }, busy, loadConversation, receiveMessage, receiveChatEvent, enqueueQuestion,
    sendDraft, editDraft, addFiles, removeFile, uploadFile, dispatchAction, resetSession,
  };
}

interface TaskChatProps {
  modelCatalog?: CliModelCatalog | null;
  active: boolean;
  connection: HubConnection;
  taskStatus: string;
  actionContext?: ActionContext;
  thread: ChatThread;
  busy: boolean;
  workers: WorkerProfile[];
  workerId: string;
  subtasks: { id: string; title: string; workerId: string; status: string; sessionId: string | null }[];
  onWorkerChange: (workerId: string) => void;
  onDraftChange: (message: string) => void;
  onAddFiles: (files: File[]) => void;
  onRemoveFile: (item: DraftAttachment) => void;
  onRetryFile: (item: DraftAttachment) => Promise<void>;
  onSend: (delivery: ChatInput['delivery'], workerId: string, override?: Partial<ModelConfig>) => void;
  onAction: (action: SupervisorAction, source: ActionSource) => Promise<boolean>;
  onResetSession: (workerId: string) => Promise<void>;
  onReload: () => void;
}

const messageTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

const deliveryLabels: Record<NonNullable<TaskMessage['deliveryStatus']>, string> = {
  queued: '排队中',
  running: '回复中',
  completed: '轮次已结束',
  failed: '执行失败',
  cancelled: '已取消',
  interrupted: '轮次已中断',
  sending: '送达待确认',
  accepted: '已交给 CLI',
  rejected: '追加失败',
  unknown: '送达待确认',
};

const previewTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);

function AttachmentLink({ filename, size, preview, download }: {
  filename: string;
  size: number;
  preview?: string;
  download?: string;
}) {
  return (
    <>
      {preview && <img className="chat-attachment-preview" src={preview} alt={filename} />}
      <span className="chat-attachment-name" title={filename}>
        <span>{filename}</span>
        <small>{formatFileSize(size)}</small>
      </span>
      {download && <a href={download} download={filename} aria-label={`下载 ${filename}`}>下载</a>}
    </>
  );
}

function DraftFile({ item, locked, onRemove, onRetry }: {
  item: DraftAttachment;
  locked: boolean;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const [preview, setPreview] = useState<string>();
  // 预览地址随草稿条目卸载释放。返回任务时可从保留的 File 重新创建。
  useEffect(() => {
    if (!item.file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(item.file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [item.file]);
  return (
    <li className="chat-attachment">
      <AttachmentLink filename={item.file.name} size={item.file.size} preview={preview}
        download={item.status === 'ready' ? chatAttachmentUrl(item.metadata.taskId, item.metadata.id) : undefined} />
      {item.status === 'uploading' && <small role="status">上传中…</small>}
      {item.status === 'failed' && (
        <>
          <small className="chat-error" role="alert">{item.error}</small>
          <button className="btn compact" type="button" onClick={onRetry} disabled={locked}>重试上传</button>
        </>
      )}
      <button className="btn compact" type="button" aria-label={`移除 ${item.file.name}`} onClick={onRemove} disabled={locked}>
        移除
      </button>
    </li>
  );
}

function pasteFiles(event: ClipboardEvent<HTMLTextAreaElement>, addFiles: (files: File[]) => void) {
  const { clipboardData } = event;
  const files = Array.from(clipboardData.files);
  const counts = new Map<string, number>();
  const fileKey = (file: File) => JSON.stringify([file.name, file.size, file.type]);
  for (const file of files) {
    const key = fileKey(file);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const item of clipboardData.items) {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    if (!file) continue;
    const key = fileKey(file);
    const count = counts.get(key) ?? 0;
    if (count) counts.set(key, count - 1);
    else files.push(file);
  }
  if (!files.length) return;
  if (!clipboardData.getData('text/plain')) event.preventDefault();
  addFiles(files);
}

const actionTitles: Record<SupervisorAction['type'], string> = {
  rework_subtask: '子任务返工',
  reassign_subtask: '转派子任务',
  update_proposal: '更新技术方案',
};

const sessionModes = [
  { value: 'resume', label: '续接原 Session（保留记忆）' },
  { value: 'fresh', label: '新建干净 Session（清空历史）' },
] as const;

interface SessionModeOptionsProps {
  value: SessionMode;
  hasSession: boolean;
  disabled: boolean;
  onChange: (mode: SessionMode) => void;
}

function SessionModeOptions({ value, hasSession, disabled, onChange }: SessionModeOptionsProps) {
  const groupId = useId();
  const hintId = `${groupId}-hint`;
  return (
    <fieldset className="chat-session-modes" disabled={disabled} aria-describedby={hasSession ? undefined : hintId}>
      <legend>返工会话模式</legend>
      {sessionModes.map(({ value: mode, label }) => (
        <label key={mode}>
          <input
            type="radio"
            name={groupId}
            value={mode}
            checked={value === mode}
            disabled={mode === 'resume' && !hasSession}
            onChange={() => onChange(mode)}
          />
          {label}
        </label>
      ))}
      {!hasSession && <small id={hintId}>该子任务暂无 Session，返工将新建会话。</small>}
    </fieldset>
  );
}

interface ActionCardProps {
  action: SupervisorAction;
  hasSession: boolean;
  pending: boolean;
  disabled: boolean;
  disabledReason?: string;
  feedback?: ActionFeedback;
  onConfirm: (action: SupervisorAction) => void;
}

function ActionCard({ action, hasSession, pending, disabled, disabledReason, feedback, onConfirm }: ActionCardProps) {
  const [selectedMode, setSelectedMode] = useState<SessionMode>();
  const updatesProposal = action.type === 'update_proposal';
  const sessionMode = hasSession ? selectedMode ?? (action.type === 'rework_subtask' ? action.sessionMode : 'resume') : 'fresh';
  const locked = disabled || Boolean(feedback?.sent) || Boolean(disabledReason);
  const statusText = pending ? '正在下发…' : feedback?.sent ? feedback.receipt?.detail ?? '已下发' : disabledReason ?? '';
  return (
    <section className="chat-action-card" aria-label="监工调度指令卡">
      <strong>监工调度指令卡</strong>
      <div>{actionTitles[action.type]}</div>
      {!updatesProposal && <div>子任务 <code>{action.subtaskId}</code></div>}
      {action.type === 'reassign_subtask' && <div>接手工人 <code>{action.targetWorkerId}</code></div>}
      <div className="chat-message-content chat-action-content">
        {updatesProposal ? action.proposalMarkdown : action.instruction}
      </div>
      {action.type === 'rework_subtask' && !feedback?.sent && (
        <SessionModeOptions value={sessionMode} hasSession={hasSession} disabled={locked} onChange={setSelectedMode} />
      )}
      {feedback?.sent === false && <div className="chat-error" role="alert">{feedback.error}</div>}
      <div className="chat-submit">
        <button
          className="btn primary compact"
          type="button"
          disabled={locked}
          onClick={() => onConfirm(action.type === 'rework_subtask' ? { ...action, sessionMode } : action)}
        >
          {feedback?.sent || action.receipt?.status === 'applied' ? '已受理' : '确认下发执行'}
        </button>
        <span role="status">{statusText}</span>
      </div>
    </section>
  );
}

export function TaskChat({
  active, connection, taskStatus, actionContext, thread, busy, workers, workerId, subtasks, modelCatalog,
  onWorkerChange, onDraftChange, onAddFiles, onRemoveFile, onRetryFile, onSend, onAction, onResetSession, onReload,
}: TaskChatProps) {
  const currentWorker = workers.find((worker) => worker.id === workerId);
  const [config, setConfig] = useState<ModelConfig>({ model: '', reasoningEffort: '' });
  useEffect(() => setConfig({ model: '', reasoningEffort: '' }), [currentWorker?.engine]);
  const [directDraft, setDirectDraft] = useState('');
  const [direct, setDirect] = useState(false);
  const [enterMode, setEnterMode] = useState<'queue' | 'steer'>('queue');
  const [selectedSubtaskId, setSelectedSubtaskId] = useState('');
  const [directMode, setDirectMode] = useState<SessionMode>('resume');
  const historyRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const followHistory = useRef(true);
  const subtask = subtasks.find((item) => item.id === selectedSubtaskId);
  const draftReady = Boolean(thread.draft.trim() || thread.draftFiles.length) &&
    thread.draftFiles.every((item) => item.status === 'ready');
  const posting = Boolean(thread.sending || thread.pendingReceipt || thread.pendingAction !== null || thread.resettingSession);
  const live = thread.activeTurn;
  const synced = connection === 'connected' && thread.synced;
  const canAppend = !posting && draftReady && synced && live?.status === 'running' && live.steer === 'ready' && Boolean(live.workerId);
  const enterDelivery = !direct && canAppend ? enterMode : 'queue';
  const appendHint = !synced ? '正在同步实时状态' :
    live?.steer === 'queue_only' ? '当前 CLI 仅支持排队发送' :
      live?.steer === 'starting' ? '等待 CLI 轮次就绪' :
        live?.steer === 'ready' ? '可追加到本轮' : '当前没有可追加的轮次';
  const queuePosition = new Map(thread.queue.map(({ messageId }, index) => [messageId, index + 1]));
  const directFeedback = thread.actionFeedback.direct;
  const sessionMode = subtask?.sessionId ? directMode : 'fresh';
  const chatSession = thread.chatSessions?.find((session) => session.workerId === workerId);
  const resetError = thread.resetSessionError?.workerId === workerId ? thread.resetSessionError.message : '';

  const getActionBlockReason = (type: SupervisorAction['type'], targetStatus?: string): string | undefined => {
    const updatesProposal = type === 'update_proposal';
    if (taskStatus === 'PLANNING' || taskStatus === 'VERIFYING' || (updatesProposal && taskStatus === 'RUNNING')) {
      return '任务运行中，暂不可下发';
    }
    if (updatesProposal && taskStatus === 'DONE') return '任务已完成';
    if (!updatesProposal && targetStatus === 'RUNNING') return '该子任务运行中';
  };
  const directBlockReason = getActionBlockReason('rework_subtask', subtask?.status);
  const cardBlockReason = (action: SupervisorAction, targetStatus?: string) => {
    if (action.type === 'update_proposal' && !action.subtasks) return '请补充完整的子任务清单后重新生成方案';
    const { binding } = action;
    if (!binding || !actionContext) return '历史指令缺少现场凭据，请重新生成';
    const current = actionContext.actionReceipts?.find((r) => r.actionId === binding.actionId) ?? action.receipt;
    if (current && current.status !== 'offered') return current.detail;
    const target = action.type === 'update_proposal' ? undefined : actionContext.subtasks.find((s) => s.id === action.subtaskId);
    if (binding.proposalVersion !== actionContext.task.proposalVersion ||
        binding.executionRunId !== (actionContext.task.executionRunId ?? null) ||
        binding.executionId !== (target?.executionId ?? null) ||
        binding.revision !== (target?.updatedAt ?? actionContext.task.updatedAt)) return '指令对应的方案或现场已变更，请重新生成';
    return getActionBlockReason(action.type, targetStatus);
  };
  const canSubmit = direct ? !busy && Boolean(directDraft.trim() && subtask) && !directBlockReason
    : !posting && Boolean(workerId) && draftReady;

  useLayoutEffect(() => {
    const history = historyRef.current;
    if (active && history && followHistory.current) history.scrollTop = history.scrollHeight;
  }, [active, thread.messages, live]);

  useLayoutEffect(() => {
    const history = historyRef.current;
    if (!active || !history) return;
    const follow = () => {
      if (followHistory.current) history.scrollTop = history.scrollHeight;
    };
    const observer = new ResizeObserver(follow);
    observer.observe(history);
    return () => observer.disconnect();
  }, [active]);

  return (
    <div className="task-chat" hidden={!active}>
      <div className="chat-history" ref={historyRef} role="log" aria-label="监工对话记录"
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          if (clientHeight > 0) followHistory.current = scrollHeight - scrollTop - clientHeight < 32;
        }}>
        {thread.historyError && (
          <div className="chat-feedback">
            <span role="alert">{thread.historyError}</span>
            <button className="btn compact" type="button" onClick={onReload}>重新加载</button>
          </div>
        )}
        {thread.messages.length === 0 && !thread.historyError && !live && (
          <div className="chat-empty">{thread.historyLoaded ? '暂无对话记录。' : '正在读取对话记录…'}</div>
        )}
        {thread.messages.map((message) => {
          const { text, action } = splitMessage(message);
          const position = queuePosition.get(message.id);
          const status = live?.messageId === message.id ? live.status : message.deliveryStatus;
          const target = action && action.type !== 'update_proposal'
            ? subtasks.find((item) => item.id === action.subtaskId)
            : undefined;
          return (
            <article key={message.id} className={`chat-message ${message.role}`}>
              <div className="chat-message-meta">
                <strong>{message.role === 'user' ? '监工' : message.workerId ?? '主控工人'}</strong>
                {message.model && <span className="badge">模型 {message.model}</span>}
                {message.reasoningEffort && <span className="badge">推理强度 {message.reasoningEffort}</span>}
                <time dateTime={message.createdAt}>{messageTime.format(new Date(message.createdAt))}</time>
              </div>
              {message.subtaskId && <div className="chat-message-meta">子任务 {message.subtaskId}</div>}
              {text && <div className="chat-message-content">{text}</div>}
              {!!message.attachments?.length && (
                <ul className="chat-attachments" aria-label="消息附件">
                  {message.attachments.map((attachment) => {
                    const url = chatAttachmentUrl(message.taskId, attachment.id);
                    return (
                      <li className="chat-attachment" key={attachment.id}>
                        <AttachmentLink filename={attachment.filename} size={attachment.size}
                          preview={previewTypes.has(attachment.mimeType) ? `${url}/preview` : undefined} download={url} />
                      </li>
                    );
                  })}
                </ul>
              )}
              {message.role === 'user' && status && (
                <div className={status === 'failed' || status === 'rejected' ? 'chat-receipt chat-error' : 'chat-receipt'}>
                  {deliveryLabels[status]}{position ? ` · 第 ${position} 位` : ''}
                  {message.deliveryError ? `：${message.deliveryError}` : ''}
                </div>
              )}
              {action && (
                <ActionCard
                  action={action}
                  hasSession={Boolean(target?.sessionId)}
                  pending={thread.pendingAction === message.id}
                  disabled={busy}
                  disabledReason={cardBlockReason(action, target?.status)}
                  feedback={thread.actionFeedback[message.id]}
                  onConfirm={(confirmedAction) => void onAction(confirmedAction, message.id)}
                />
              )}
            </article>
          );
        })}
        {live && (live.status === 'running' || live.partialText) && (
          <article key={`live-${live.turnId}`} className="chat-message assistant chat-live" aria-label="实时回复">
            <div className="chat-message-meta">
              <strong>{live.workerId ?? '主控工人'}</strong>
              <span>{synced ? deliveryLabels[live.status] : '正在同步实时回复'}</span>
            </div>
            {live.partialText
              ? <div className="chat-message-content">{live.partialText}</div>
              : <div className="chat-empty">正在等待主控回复…</div>}
          </article>
        )}
      </div>
      <form
        className="chat-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!canSubmit) return;
          if (direct && subtask) {
            const sent = await onAction({
              type: 'rework_subtask', subtaskId: subtask.id, instruction: directDraft.trim(), sessionMode,
            }, 'direct');
            if (sent) setDirectDraft((current) => current === directDraft ? '' : current);
          } else {
            onSend('queue', workerId, config);
          }
        }}
      >
        <label className="chat-worker">
          对话模式
          <select value={direct ? 'direct' : 'diagnose'} disabled={posting} onChange={(event) => setDirect(event.target.value === 'direct')}>
            <option value="diagnose">普通咨询</option>
            <option value="direct">直接向指定子任务下发返工指令</option>
          </select>
        </label>
        {direct ? (
          <>
            <label className="chat-worker">
              返工子任务
              <select
                value={subtask?.id ?? ''}
                disabled={busy || subtasks.length === 0}
                onChange={(event) => {
                  setSelectedSubtaskId(event.target.value);
                  setDirectMode('resume');
                }}
              >
                <option value="" disabled>{subtasks.length ? '请选择子任务' : '暂无子任务'}</option>
                {subtasks.map((item) => (
                  <option key={item.id} value={item.id}>{item.id} · {item.title}（{item.workerId}）</option>
                ))}
              </select>
            </label>
            {subtask && (
              <SessionModeOptions value={sessionMode} hasSession={Boolean(subtask.sessionId)} disabled={busy || Boolean(directBlockReason)} onChange={setDirectMode} />
            )}
          </>
        ) : (
          <>
            <label className="chat-worker">
              主控工人
              <select value={workerId} disabled={workers.length === 0} onChange={(event) => onWorkerChange(event.target.value)}>
                {workers.length === 0 && <option value="">暂无可选工人</option>}
                {workers.map((worker) => (
                  <option key={worker.id} value={worker.id}>
                    {worker.id}{worker.status !== 'AVAILABLE' ? `（${worker.status}）` : ''}
                  </option>
                ))}
              </select>
            </label>
            {currentWorker && (
              <div className="chat-model-row">
                <ModelControls key={currentWorker.engine} engine={currentWorker.engine} catalog={modelCatalog}
                  {...config} inheritedModel={currentWorker.model} inheritedEffort={currentWorker.reasoningEffort}
                  mode="override" compact disabled={posting} onChange={setConfig} />
              </div>
            )}
            {workerId && (
              <div className="chat-worker chat-session-status">
                <span role="status">
                  会话记忆{' '}
                  {chatSession ? (
                    <span className="badge" title={chatSession.sessionId}>已绑定&nbsp;<code>{chatSession.sessionId.slice(0, 10)}</code></span>
                  ) : thread.chatSessionsError ? '无法读取' : thread.chatSessions === null ? '读取中…' : '未绑定'}
                </span>
                <button className="btn compact" type="button" disabled={busy || !chatSession} onClick={() => void onResetSession(workerId)}>
                  {thread.resettingSession ? '正在清空…' : '新开会话'}
                </button>
              </div>
            )}
            {workerId && thread.chatSessionsError && <div className="chat-error" role="alert">{thread.chatSessionsError}</div>}
            {resetError && <div className="chat-error" role="alert">{resetError}</div>}
          </>
        )}
        <textarea
          rows={3}
          aria-label={direct ? '返工指令' : '向主控提问'}
          placeholder={`${direct ? '输入返工指令' : '输入要向主控询问的问题'}，Enter 发送，Shift+Enter 换行`}
          value={direct ? directDraft : thread.draft}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== 'Enter' ||
              event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
            event.preventDefault();
            if (enterDelivery === 'steer') onSend('steer', workerId);
            else if (canSubmit) event.currentTarget.form?.requestSubmit();
          }}
          onChange={(event) => (direct ? setDirectDraft : onDraftChange)(event.target.value)}
          onPaste={direct ? undefined : (event) => pasteFiles(event, onAddFiles)}
        />
        {direct && directFeedback?.sent === false && <div className="chat-error" role="alert">{directFeedback.error}</div>}
        {!direct && (
          <>
            <input type="file" multiple hidden ref={fileInput} aria-label="选择咨询附件" onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              if (files.length) onAddFiles(files);
              event.currentTarget.value = '';
            }} />
            {!!thread.draftFiles.length && (
              <ul className="chat-attachments chat-draft-files" aria-label="草稿附件">
                {thread.draftFiles.map((item) => <DraftFile key={item.id} item={item} locked={Boolean(thread.sending || thread.pendingReceipt)}
                  onRemove={() => onRemoveFile(item)} onRetry={() => void onRetryFile(item)} />)}
              </ul>
            )}
            <div className="chat-turn-status" role="status">
              {live?.status === 'running' && <span>本轮工人 <strong>{live.workerId}</strong>{live.subtaskId && ` · ${live.subtaskId}`}</span>}
              <span>{appendHint}{thread.queue.length > 0 && ` · ${thread.queue.length} 条排队`}</span>
            </div>
            {thread.deliveryFeedback && (
              <div className={thread.deliveryFeedback.error ? 'chat-error' : 'chat-receipt'}
                role={thread.deliveryFeedback.error ? 'alert' : 'status'}>{thread.deliveryFeedback.text}</div>
            )}
          </>
        )}
        <div className="chat-submit">
          {direct ? (
            <span role="status">{thread.pendingAction === 'direct' ? '正在下发…' : directFeedback?.sent
              ? directFeedback.receipt?.detail ?? '已下发返工指令' : directBlockReason}</span>
          ) : (
            <>
              <button className="btn compact" type="button" onClick={() => fileInput.current?.click()}>添加附件</button>
              {live?.status === 'running' && <select className="chat-enter-mode" aria-label="回车动作"
                value={enterDelivery} disabled={!canAppend}
                onChange={(event) => setEnterMode(event.target.value === 'steer' ? 'steer' : 'queue')}>
                <option value="queue">回车：排队发送</option>
                <option value="steer">回车：追加到本轮</option>
              </select>}
              <button className="btn compact" type="button" disabled={!canAppend} onClick={() => onSend('steer', workerId)}>
                {thread.sending === 'steer' || thread.pendingReceipt ? '送达待确认…' : '追加到本轮'}
              </button>
            </>
          )}
          <button className="btn primary" type="submit" disabled={!canSubmit}>
            {direct ? '下发返工指令' : thread.sending === 'queue' ? '正在提交…' : '排队发送'}
          </button>
        </div>
      </form>
    </div>
  );
}
