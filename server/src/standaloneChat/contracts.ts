import type { ReasoningEffort } from '../types.js';

export interface Session {
  id: string;
  workerId: string;
  createdAt: string;
  updatedAt: string;
}

export interface Attachment {
  id: string;
  sessionId: string;
  turnId: string | null;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

export interface SendSteerInput {
  requestId: string;
  message: string;
  attachmentIds: string[];
}

export interface SendTurnInput extends SendSteerInput {
  model?: string;
  reasoningEffort?: ReasoningEffort;
  kimiLocalTrustConfirmed?: boolean;
}

export type ActiveTurnStatus = 'queued' | 'running';
export type TerminalTurnStatus = 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type TurnStatus = ActiveTurnStatus | TerminalTurnStatus;
export type SteerCapability = 'starting' | 'ready' | 'queue_only' | 'ending';
export type SteerStatus = 'sending' | 'accepted' | 'rejected' | 'unknown';

export interface TurnSteer {
  id: string;
  sessionId: string;
  turnId: string;
  requestId: string;
  message: string;
  attachments: Attachment[];
  status: SteerStatus;
  publicError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TurnResult {
  finalText: string | null;
  publicError: string | null;
  truncated: boolean;
}

export interface Turn extends Omit<SendTurnInput, 'attachmentIds'>, TurnResult {
  id: string;
  sessionId: string;
  attachments: Attachment[];
  steers?: TurnSteer[];
  steerCapability?: SteerCapability;
  status: TurnStatus;
  lastSeq: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TurnEventData {
  state: { status: ActiveTurnStatus; steer?: SteerCapability };
  assistantDelta: { text: string };
  progress: { message: string };
  diagnostic: { message: string; truncated?: true };
  done: TurnResult & { status: TerminalTurnStatus };
}

export type TurnEventKind = keyof TurnEventData;

export type TurnEvent<K extends TurnEventKind = TurnEventKind> = {
  [Kind in K]: { seq: number; sessionId: string; turnId: string; kind: Kind; data: TurnEventData[Kind] };
}[K];

export interface PageInput {
  /** 上一页返回的游标，省略时读取第一页。 */
  before?: string;
  limit?: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
