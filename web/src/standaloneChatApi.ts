import type {
  Attachment, Page, SendSteerInput, SendTurnInput, Session, SteerCapability, Turn, TurnEvent, TurnSteer,
} from '../../server/src/standaloneChat/contracts';
import { api, ApiError, MAX_ATTACHMENT_SIZE, MAX_ATTACHMENT_SIZE_MB } from './api';

export type { Attachment, Page, SendSteerInput, SendTurnInput, Session, SteerCapability, Turn, TurnEvent, TurnSteer };

const root = '/api/chatSessions';
const sessionUrl = (id: string) => `${root}/${encodeURIComponent(id)}`;
const turnUrl = (sessionId: string, turnId: string) => `${sessionUrl(sessionId)}/turns/${encodeURIComponent(turnId)}`;
const pageQuery = (before?: string) => before ? `?before=${encodeURIComponent(before)}` : '';

export function listSessions(signal: AbortSignal, before?: string) {
  return api<Page<Session>>(`${root}${pageQuery(before)}`, { signal, cache: 'no-store' });
}

export function readSession(id: string, signal: AbortSignal, before?: string) {
  return api<{ session: Session; turns: Page<Turn> }>(
    `${sessionUrl(id)}${pageQuery(before)}`, { signal, cache: 'no-store' },
  );
}

export function createSession(workerId: string) {
  return api<Session>(root, { method: 'POST', body: JSON.stringify({ workerId }) });
}

export function sendTurn(id: string, input: SendTurnInput) {
  return api<Turn>(`${sessionUrl(id)}/turns`, {
    method: 'POST', body: JSON.stringify(input), signal: AbortSignal.timeout(20_000),
  });
}

export async function steerTurn(sessionId: string, turnId: string, input: SendSteerInput): Promise<TurnSteer> {
  const response = await fetch(`${turnUrl(sessionId, turnId)}/steers`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input), signal: AbortSignal.timeout(20_000),
  }).catch(() => { throw new Error('无法连接 Agent Hub 服务'); });
  const data = await response.json().catch(() => undefined);
  // CLI 拒绝时仍返回已保存的回执，用于在轮次内展示失败原因。
  if (response.status === 409 && data?.code === 'STEER_REJECTED' && data?.status === 'rejected') return data;
  if (!response.ok) {
    const message = typeof data?.message === 'string' ? data.message : data?.error;
    throw new ApiError(typeof message === 'string' ? message : `请求失败（HTTP ${response.status}）`,
      response.status, typeof data?.code === 'string' ? data.code : undefined);
  }
  if (!data) throw new Error('服务返回了无效的追加回执');
  return data;
}

export function stopTurn(sessionId: string, turnId: string) {
  return api<Turn>(`${turnUrl(sessionId, turnId)}/stop`, { method: 'POST' });
}

export function attachmentUrl({ sessionId, id }: Pick<Attachment, 'sessionId' | 'id'>, preview = false) {
  return `${sessionUrl(sessionId)}/attachments/${encodeURIComponent(id)}${preview ? '/preview' : ''}`;
}

export async function uploadAttachment(id: string, file: File) {
  if (file.size > MAX_ATTACHMENT_SIZE) throw new Error(`单个附件不能超过 ${MAX_ATTACHMENT_SIZE_MB} MB`);
  return api<Attachment>(`${sessionUrl(id)}/attachments`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Attachment-Filename': encodeURIComponent(file.name),
      'X-Attachment-Mime-Type': encodeURIComponent(file.type || 'application/octet-stream'),
    },
    body: file,
  });
}

export async function removeAttachment(attachment: Attachment) {
  try {
    await api<{ ok: true }>(attachmentUrl(attachment), { method: 'DELETE' });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
}

/** 读取一次 SSE 连接，消费方持有游标并决定是否重连。 */
export async function readTurnEvents(
  sessionId: string, turnId: string, after: number, signal: AbortSignal,
  onOpen: () => void, onEvent: (event: TurnEvent) => boolean,
) {
  const response = await fetch(`${turnUrl(sessionId, turnId)}/events?after=${after}`, {
    headers: { Accept: 'text/event-stream' }, signal, cache: 'no-store',
  });
  if (!response.ok) throw new ApiError(`读取聊天事件失败（HTTP ${response.status}）`, response.status);
  if (!response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
    throw new Error('服务未返回聊天事件流');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    onOpen();
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done || signal.aborted) return;
      pending += decoder.decode(chunk.value, { stream: true });
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop() ?? '';
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        if (data && onEvent(JSON.parse(data) as TurnEvent)) return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
