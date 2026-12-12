import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { AttachmentError, validateUploadLength, validateUploadMeta } from '../attachments.js';
import type { UploadMetadata } from '../attachments.js';
import { DATA_DIR, db, nowIso, writeTransaction } from '../db.js';
import { isCliModel, isReasoningEffort } from '../types.js';
import { StandaloneChatFiles } from './attachments.js';
import type {
  Attachment, Page, PageInput, SendSteerInput, SendTurnInput, Session, SteerCapability, SteerStatus, TerminalTurnStatus,
  Turn, TurnEvent, TurnEventData, TurnEventKind, TurnSteer,
} from './contracts.js';

export const CHAT_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_TURN_EVENTS = 512;
export const MAX_TURN_EVENT_BYTES = 256 * 1024;
export const MAX_FINAL_TEXT_BYTES = 128 * 1024;
const MAX_PUBLIC_ERROR_BYTES = 1024;
const MAX_PAGE_SIZE = 100;
const MAX_EVENT_PAGE_SIZE = 100;
const MAX_PENDING_TURNS = 20;
const ATTACHMENT_UNAVAILABLE = '聊天附件不存在、未上传完成、已失效或已发送';
const TERMINAL_ERRORS = {
  failed: '聊天执行失败，请重试。',
  cancelled: '聊天已取消。',
  interrupted: '服务重启，聊天已中断。',
};

type Row = Record<string, SQLOutputValue>;
type FileKey = Pick<Attachment, 'id' | 'sessionId' | 'filename'>;
type OutputKind = 'assistantDelta' | 'progress' | 'diagnostic';
export type AppendTurnEvent = {
  [Kind in OutputKind]: { kind: Kind; data: TurnEventData[Kind] };
}[OutputKind];

export type FinishTurnInput =
  | { status: 'completed'; finalText: string }
  | { status: Exclude<TerminalTurnStatus, 'completed'>; publicError?: string };

export class StandaloneChatStoreError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code?: string) {
    super(message);
  }
}

// SQLite 驱动读取文本时会在空字符处截断，聊天正文和结果按 UTF-8 字节还原。
const selectTurn = `
  SELECT t.id, t.session_id, t.request_hash, t.model, t.reasoning_effort, t.kimi_local_trust_confirmed,
    t.status, t.truncated, t.last_seq, t.created_at, t.started_at, t.finished_at,
    CAST(t.request_id AS BLOB) AS request_id, CAST(t.message AS BLOB) AS message,
    CAST(t.final_text AS BLOB) AS final_text, CAST(t.public_error AS BLOB) AS public_error, (
    SELECT json_group_array(json_object(
      'id', a.id, 'sessionId', a.session_id, 'turnId', a.turn_id, 'filename', a.filename,
      'mimeType', a.mime_type, 'size', a.size, 'createdAt', a.created_at
    ) ORDER BY a.position)
    FROM standalone_chat_attachments a WHERE a.session_id = t.session_id AND a.turn_id = t.id
  ) AS attachments
  FROM standalone_chat_turns t
`;

const selectSteer = `
  SELECT s.*, CAST(s.request_id AS BLOB) AS request_id_bytes, CAST(s.message AS BLOB) AS message_bytes,
    CAST(s.public_error AS BLOB) AS public_error_bytes, (
    SELECT json_group_array(json_object(
      'id', a.id, 'sessionId', a.session_id, 'turnId', a.turn_id, 'filename', a.filename,
      'mimeType', a.mime_type, 'size', a.size, 'createdAt', a.created_at
    ) ORDER BY a.position)
    FROM standalone_chat_attachments a WHERE a.session_id = s.session_id AND a.steer_id = s.id
  ) AS attachments
  FROM standalone_chat_steers s
`;

function mapSession(row: Row): Session {
  return {
    id: String(row.id),
    workerId: String(row.worker_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function fileKey(row: Row): FileKey {
  return { id: String(row.id), sessionId: String(row.session_id), filename: String(row.filename) };
}

function mapAttachment(row: Row): Attachment {
  return {
    ...fileKey(row),
    turnId: row.turn_id as string | null,
    mimeType: String(row.mime_type),
    size: Number(row.size),
    createdAt: String(row.created_at),
  };
}

function decodeText(value: SQLOutputValue): string {
  return Buffer.from(value as Uint8Array).toString('utf8');
}

function mapTurn(row: Row): Turn {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    requestId: decodeText(row.request_id),
    message: decodeText(row.message),
    ...(row.model !== null && { model: String(row.model) }),
    ...(isReasoningEffort(row.reasoning_effort) && { reasoningEffort: row.reasoning_effort }),
    ...(row.kimi_local_trust_confirmed !== null && { kimiLocalTrustConfirmed: Boolean(row.kimi_local_trust_confirmed) }),
    attachments: JSON.parse(String(row.attachments)),
    steers: [],
    status: row.status as Turn['status'],
    finalText: row.final_text === null ? null : decodeText(row.final_text),
    publicError: row.public_error === null ? null : decodeText(row.public_error),
    truncated: Boolean(row.truncated),
    lastSeq: Number(row.last_seq),
    createdAt: String(row.created_at),
    startedAt: row.started_at as string | null,
    finishedAt: row.finished_at as string | null,
  };
}

function mapSteer(row: Row): TurnSteer {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    turnId: String(row.turn_id),
    requestId: decodeText(row.request_id_bytes),
    message: decodeText(row.message_bytes),
    attachments: JSON.parse(String(row.attachments)),
    status: row.status as SteerStatus,
    publicError: row.public_error_bytes === null ? null : decodeText(row.public_error_bytes),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapEvent(row: Row): TurnEvent {
  return {
    sessionId: String(row.session_id),
    turnId: String(row.turn_id),
    seq: Number(row.seq),
    kind: row.kind,
    data: JSON.parse(String(row.data)),
  } as TurnEvent;
}

function pageLimit(limit: number, max: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new StandaloneChatStoreError(`分页大小必须在 1 到 ${max} 之间`, 400);
  }
  return limit;
}

function makePage<T extends { id: string }>(rows: Row[], limit: number, map: (row: Row) => T): Page<T> {
  const items = rows.slice(0, limit).map(map);
  return { items, nextCursor: rows.length > limit ? items[limit - 1].id : null };
}

function validateMessageInput(input: SendSteerInput): void {
  if (!input || typeof input.requestId !== 'string' || !input.requestId.trim() || typeof input.message !== 'string' ||
      !Array.isArray(input.attachmentIds) || input.attachmentIds.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new StandaloneChatStoreError('聊天请求编号、正文或附件编号无效', 400);
  }
}

function steerRequestHash(turnId: string, input: SendSteerInput): string {
  validateMessageInput(input);
  if (!input.message.trim() && !input.attachmentIds.length) {
    throw new StandaloneChatStoreError('请输入文字或上传附件', 400);
  }
  return createHash('sha256').update(JSON.stringify([turnId, input.message, input.attachmentIds])).digest('hex');
}

function requestHash(input: SendTurnInput): string {
  validateMessageInput(input);
  if (input.model !== undefined && !isCliModel(input.model)) {
    throw new StandaloneChatStoreError('模型必须是无控制字符的单行文本', 400);
  }
  if (input.reasoningEffort !== undefined && !isReasoningEffort(input.reasoningEffort)) {
    throw new StandaloneChatStoreError('推理强度无效', 400);
  }
  if (input.kimiLocalTrustConfirmed !== undefined && typeof input.kimiLocalTrustConfirmed !== 'boolean') {
    throw new StandaloneChatStoreError('本地信任确认必须为布尔值', 400);
  }
  return createHash('sha256').update(JSON.stringify([
    input.message, input.attachmentIds, input.model, input.reasoningEffort, input.kimiLocalTrustConfirmed,
  ])).digest('hex');
}

function draftCutoff(maxAgeMs = CHAT_DRAFT_TTL_MS): string {
  return new Date(Date.now() - maxAgeMs).toISOString();
}

function limitUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text.slice(0, maxBytes + 1));
  if (buffer.length <= maxBytes) return { text: buffer.toString('utf8'), truncated: false };
  let end = maxBytes;
  while ((buffer[end] & 0xc0) === 0x80) end--;
  return { text: buffer.toString('utf8', 0, end), truncated: true };
}

export class StandaloneChatStore {
  private readonly files: StandaloneChatFiles;

  constructor(private readonly database: DatabaseSync = db, dataDir = DATA_DIR) {
    this.files = new StandaloneChatFiles(dataDir);
  }

  createSession(workerId: string): Session {
    const now = nowIso();
    const session = { id: randomUUID(), workerId, createdAt: now, updatedAt: now };
    const inserted = this.database.prepare(`
      INSERT INTO standalone_chat_sessions (id, worker_id, created_at, updated_at)
      SELECT ?, id, ?, ? FROM workers WHERE id = ?
    `).run(session.id, session.createdAt, session.updatedAt, workerId);
    if (!inserted.changes) throw new StandaloneChatStoreError('找不到工人', 404);
    return session;
  }

  getSession(sessionId: string): Session | null {
    const row = this.database.prepare('SELECT * FROM standalone_chat_sessions WHERE id = ?').get(sessionId);
    return row ? mapSession(row) : null;
  }

  listSessions({ before, limit = 30 }: PageInput = {}): Page<Session> {
    const size = pageLimit(limit, MAX_PAGE_SIZE);
    const cursor = before === undefined ? undefined : this.database.prepare(
      'SELECT page_id FROM standalone_chat_sessions WHERE id = ?',
    ).get(before);
    if (before !== undefined && !cursor) throw new StandaloneChatStoreError('会话分页游标无效', 400);
    const rows = cursor
      ? this.database.prepare('SELECT * FROM standalone_chat_sessions WHERE page_id < ? ORDER BY page_id DESC LIMIT ?')
        .all(cursor.page_id, size + 1)
      : this.database.prepare('SELECT * FROM standalone_chat_sessions ORDER BY page_id DESC LIMIT ?').all(size + 1);
    return makePage(rows, size, mapSession);
  }

  getTurn(sessionId: string, turnId: string): Turn | null {
    const row = this.database.prepare(`${selectTurn} WHERE t.session_id = ? AND t.id = ?`).get(sessionId, turnId);
    return row ? { ...mapTurn(row), steers: this.listTurnSteers(sessionId, [turnId]).get(turnId) ?? [] } : null;
  }

  listTurns(sessionId: string, { before, limit = 30 }: PageInput = {}): Page<Turn> {
    this.requireSession(sessionId);
    const size = pageLimit(limit, MAX_PAGE_SIZE);
    const cursor = before === undefined ? undefined : this.database.prepare(
      'SELECT page_id FROM standalone_chat_turns WHERE session_id = ? AND id = ?',
    ).get(sessionId, before);
    if (before !== undefined && !cursor) throw new StandaloneChatStoreError('聊天轮次分页游标无效', 400);
    const rows = cursor
      ? this.database.prepare(`${selectTurn} WHERE t.session_id = ? AND t.page_id < ? ORDER BY t.page_id DESC LIMIT ?`)
        .all(sessionId, cursor.page_id, size + 1)
      : this.database.prepare(`${selectTurn} WHERE t.session_id = ? ORDER BY t.page_id DESC LIMIT ?`)
        .all(sessionId, size + 1);
    const page = makePage(rows, size, mapTurn);
    const steers = this.listTurnSteers(sessionId, page.items.map(({ id }) => id));
    for (const turn of page.items) turn.steers = steers.get(turn.id) ?? [];
    return page;
  }

  getNextQueuedTurn(sessionId: string): Turn | null {
    const row = this.database.prepare(`${selectTurn}
      WHERE t.session_id = ? AND t.status = ? ORDER BY t.page_id LIMIT 1
    `).get(sessionId, 'queued');
    return row ? mapTurn(row) : null;
  }

  hasRunningTurn(sessionId: string): boolean {
    return Boolean(this.database.prepare('SELECT 1 FROM standalone_chat_turns WHERE session_id = ? AND status = ?')
      .get(sessionId, 'running'));
  }

  sendTurn(sessionId: string, input: SendTurnInput): { turn: Turn; created: boolean } {
    const hash = requestHash(input);
    return writeTransaction(this.database, () => {
      const existing = this.database.prepare('SELECT id, request_hash FROM standalone_chat_turns WHERE session_id = ? AND request_id = ?')
        .get(sessionId, input.requestId);
      if (existing) {
        if (existing.request_hash !== hash) throw new StandaloneChatStoreError('请求编号已用于不同的聊天内容', 409);
        return { turn: this.getTurn(sessionId, String(existing.id))!, created: false };
      }
      this.requireSession(sessionId);
      const pending = this.database.prepare('SELECT COUNT(*) AS total FROM standalone_chat_turns WHERE session_id = ? AND finished_at IS NULL')
        .get(sessionId);
      if (Number(pending?.total) >= MAX_PENDING_TURNS) {
        throw new StandaloneChatStoreError('当前会话排队消息已达上限，请稍后再发', 409);
      }
      const turnId = randomUUID();
      const now = nowIso();
      this.database.prepare(`
        INSERT INTO standalone_chat_turns (id, session_id, request_id, request_hash, message, model,
          reasoning_effort, kimi_local_trust_confirmed, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(turnId, sessionId, input.requestId, hash, input.message, input.model ?? null,
        input.reasoningEffort ?? null, input.kimiLocalTrustConfirmed === undefined ? null : Number(input.kimiLocalTrustConfirmed),
        'queued', now);
      this.bindAttachments(sessionId, turnId, null, input.attachmentIds);
      this.insertEvent(sessionId, turnId, 'state', { status: 'queued' });
      this.touchSession(sessionId, now);
      return { turn: this.getTurn(sessionId, turnId)!, created: true };
    });
  }

  /** 仅排队中的轮次可领取，同一轮次只会追加一次运行事件。 */
  startTurn(sessionId: string, turnId: string, steer?: SteerCapability): TurnEvent<'state'> | null {
    return writeTransaction(this.database, () => {
      const row = this.turnRow(sessionId, turnId);
      if (row?.status !== 'queued' || this.hasRunningTurn(sessionId)) return null;
      this.database.prepare('UPDATE standalone_chat_turns SET status = ?, started_at = ? WHERE session_id = ? AND id = ?')
        .run('running', nowIso(), sessionId, turnId);
      return this.insertEvent(sessionId, turnId, 'state', { status: 'running', ...(steer && { steer }) });
    });
  }

  appendStateEvent(sessionId: string, turnId: string, data: TurnEventData['state']): TurnEvent<'state'> | null {
    return writeTransaction(this.database, () => {
      if (data.status !== 'running' || this.turnRow(sessionId, turnId)?.status !== 'running') return null;
      return this.insertEvent(sessionId, turnId, 'state', data);
    });
  }

  getSteerByRequest(sessionId: string, turnId: string, input: SendSteerInput): TurnSteer | null {
    return this.findSteerRequest(sessionId, input.requestId, steerRequestHash(turnId, input));
  }

  createSteer(sessionId: string, turnId: string, input: SendSteerInput): { steer: TurnSteer; created: boolean } {
    const hash = steerRequestHash(turnId, input);
    return writeTransaction(this.database, () => {
      const existing = this.findSteerRequest(sessionId, input.requestId, hash);
      if (existing) return { steer: existing, created: false };
      if (this.turnRow(sessionId, turnId)?.status !== 'running') {
        throw new StandaloneChatStoreError('指定聊天轮次已结束或已更换', 409, 'TURN_EXPIRED');
      }
      const id = randomUUID();
      const now = nowIso();
      this.database.prepare(`
        INSERT INTO standalone_chat_steers (id, session_id, turn_id, request_id, request_hash, message, status,
          created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, sessionId, turnId, input.requestId, hash, input.message, 'sending', now, now);
      this.bindAttachments(sessionId, null, id, input.attachmentIds);
      this.touchSession(sessionId, now);
      return { steer: this.getSteer(sessionId, id)!, created: true };
    });
  }

  finishSteer(sessionId: string, steerId: string,
    { status, publicError }: { status: Exclude<SteerStatus, 'sending'>; publicError?: string | null }): TurnSteer | null {
    return writeTransaction(this.database, () => {
      const error = publicError ? limitUtf8(publicError, MAX_PUBLIC_ERROR_BYTES).text : null;
      this.database.prepare(`
        UPDATE standalone_chat_steers SET status = ?, public_error = ?, updated_at = ?
        WHERE session_id = ? AND id = ? AND status = ?
      `).run(status, error, nowIso(), sessionId, steerId, 'sending');
      return this.getSteer(sessionId, steerId);
    });
  }

  listTurnSteers(sessionId: string, turnIds: string[]): Map<string, TurnSteer[]> {
    const byTurn = new Map<string, TurnSteer[]>();
    if (turnIds.length === 0) return byTurn;
    const rows = this.database.prepare(`${selectSteer}
      WHERE s.session_id = ? AND s.turn_id IN (SELECT value FROM json_each(?)) ORDER BY s.page_id
    `).all(sessionId, JSON.stringify(turnIds));
    for (const row of rows) {
      const steer = mapSteer(row);
      const items = byTurn.get(steer.turnId);
      if (items) items.push(steer);
      else byTurn.set(steer.turnId, [steer]);
    }
    return byTurn;
  }

  /** 容量超出时只写一条截断事件，为终态保留序号和空间。 */
  appendTurnEvent(sessionId: string, turnId: string, event: AppendTurnEvent): TurnEvent<OutputKind> | null {
    return writeTransaction(this.database, () => {
      const row = this.turnRow(sessionId, turnId);
      if (row?.status !== 'running' || row.truncated) return null;
      const text = event.kind === 'assistantDelta' ? event.data.text : event.data.message;
      const remaining = MAX_TURN_EVENT_BYTES - Number(row.output_bytes);
      const data = event.kind === 'assistantDelta' ? { text } : { message: text };
      const encoded = Number(row.last_seq) >= MAX_TURN_EVENTS - 2 || text.length > remaining ? '' : JSON.stringify(data);
      const bytes = Buffer.byteLength(encoded);
      if (!encoded || bytes > remaining) {
        return this.insertEvent(sessionId, turnId, 'diagnostic', {
          message: '本轮输出已达到存储上限，后续增量已截断。',
          truncated: true,
        }, { truncated: true });
      }
      return this.insertEvent(sessionId, turnId, event.kind, data, { encoded, bytes });
    });
  }

  listTurnEvents(sessionId: string, turnId: string, after = 0, limit = MAX_EVENT_PAGE_SIZE): TurnEvent[] {
    if (!Number.isSafeInteger(after) || after < 0) throw new StandaloneChatStoreError('事件序号必须为非负整数', 400);
    if (!this.turnRow(sessionId, turnId)) throw new StandaloneChatStoreError('找不到聊天轮次', 404);
    return this.database.prepare(`
      SELECT * FROM standalone_chat_events WHERE session_id = ? AND turn_id = ? AND seq > ? ORDER BY seq LIMIT ?
    `).all(sessionId, turnId, after, pageLimit(limit, MAX_EVENT_PAGE_SIZE)).map(mapEvent);
  }

  /** publicError 由调用方提供可公开的中文提示，原始 CLI 错误留在服务端。 */
  finishTurn(sessionId: string, turnId: string, input: FinishTurnInput): TurnEvent<'done'> | null {
    return writeTransaction(this.database, () => {
      const row = this.turnRow(sessionId, turnId);
      if (!row || row.finished_at !== null || (row.status === 'queued' && input.status === 'completed')) return null;
      return this.completeTurn(row, input);
    });
  }

  /** 服务进程确认取得数据目录使用权后调用，恢复排队和运行中的轮次。 */
  recoverInterruptedTurns(): number {
    return writeTransaction(this.database, () => {
      const rows = this.database.prepare('SELECT * FROM standalone_chat_turns WHERE finished_at IS NULL').all();
      for (const row of rows) this.completeTurn(row, { status: 'interrupted' });
      this.database.prepare(`
        UPDATE standalone_chat_steers SET status = ?, public_error = ?, updated_at = ? WHERE status = ?
      `).run('unknown', '服务重启前未收到追加回执，送达状态未知', nowIso(), 'sending');
      return rows.length;
    });
  }

  getNativeSessionId(sessionId: string): string | null {
    const row = this.database.prepare('SELECT native_session_id FROM standalone_chat_sessions WHERE id = ?').get(sessionId);
    return (row?.native_session_id as string | null | undefined) ?? null;
  }

  setNativeSessionId(sessionId: string, turnId: string, nativeSessionId: string | null): boolean {
    return writeTransaction(this.database, () => {
      if (this.turnRow(sessionId, turnId)?.status !== 'running') return false;
      this.database.prepare('UPDATE standalone_chat_sessions SET native_session_id = ? WHERE id = ?')
        .run(nativeSessionId, sessionId);
      return true;
    });
  }

  async uploadAttachment(sessionId: string, stream: Readable, meta: UploadMetadata, signal?: AbortSignal): Promise<Attachment> {
    let key: FileKey | undefined;
    let fileCreated = false;
    try {
      const { filename, mimeType } = validateUploadMeta(meta.filename, meta.mimeType);
      validateUploadLength(meta.contentLength);
      const id = randomUUID();
      const reserved = this.database.prepare(`
        INSERT INTO standalone_chat_attachments (id, session_id, filename, mime_type, created_at)
        SELECT ?, id, ?, ?, ? FROM standalone_chat_sessions WHERE id = ?
      `).run(id, filename, mimeType, nowIso(), sessionId);
      if (!reserved.changes) throw new StandaloneChatStoreError('找不到聊天会话', 404);
      key = { id, sessionId, filename };
      const size = await this.files.write(key, stream, { filename, mimeType, contentLength: meta.contentLength }, {
        signal,
        onFileCreated: () => { fileCreated = true; },
      });
      if (!this.files.getPath(key, size)) throw new AttachmentError('聊天附件文件无效', 409);
      const row = this.database.prepare(`
        UPDATE standalone_chat_attachments SET size = ?, created_at = ?
        WHERE session_id = ? AND id = ? AND size IS NULL RETURNING *
      `).get(size, nowIso(), sessionId, id);
      if (!row) throw new AttachmentError('聊天草稿附件已失效，请重新上传', 409);
      return mapAttachment(row);
    } catch (error) {
      stream.destroy();
      if (key) {
        // 文件清理失败时保留上传记录，供草稿过期清理重试。
        if (fileCreated) this.files.remove(key);
        this.database.prepare('DELETE FROM standalone_chat_attachments WHERE session_id = ? AND id = ? AND size IS NULL')
          .run(sessionId, key.id);
      }
      throw error;
    }
  }

  getAttachment(sessionId: string, id: string): Attachment | null {
    const row = this.attachmentRow(sessionId, id);
    return row ? mapAttachment(row) : null;
  }

  /** 服务端读取入口，返回值中的路径只用于本地读取。 */
  getAttachmentFile(sessionId: string, id: string): { attachment: Attachment; filePath: string; steerId: string | null } | null {
    const row = this.attachmentRow(sessionId, id);
    if (!row) return null;
    const attachment = mapAttachment(row);
    const filePath = this.files.getPath(attachment, attachment.size);
    return filePath ? { attachment, filePath, steerId: row.steer_id as string | null } : null;
  }

  deleteDraftAttachment(sessionId: string, id: string): boolean {
    return this.removeDrafts(`
      DELETE FROM standalone_chat_attachments
      WHERE session_id = ? AND id = ? AND turn_id IS NULL AND steer_id IS NULL AND size IS NOT NULL
      RETURNING id, session_id, filename
    `, sessionId, id) > 0;
  }

  cleanupExpiredDrafts(maxAgeMs = CHAT_DRAFT_TTL_MS): number {
    return this.removeDrafts(`
      DELETE FROM standalone_chat_attachments WHERE turn_id IS NULL AND steer_id IS NULL AND created_at <= ?
      RETURNING id, session_id, filename
    `, draftCutoff(maxAgeMs));
  }

  private requireSession(sessionId: string): void {
    if (!this.getSession(sessionId)) throw new StandaloneChatStoreError('找不到聊天会话', 404);
  }

  private touchSession(sessionId: string, now: string): void {
    this.database.prepare('UPDATE standalone_chat_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
  }

  private turnRow(sessionId: string, turnId: string): Row | undefined {
    return this.database.prepare('SELECT * FROM standalone_chat_turns WHERE session_id = ? AND id = ?').get(sessionId, turnId);
  }

  private getSteer(sessionId: string, steerId: string): TurnSteer | null {
    const row = this.database.prepare(`${selectSteer} WHERE s.session_id = ? AND s.id = ?`).get(sessionId, steerId);
    return row ? mapSteer(row) : null;
  }

  private findSteerRequest(sessionId: string, requestId: string, hash: string): TurnSteer | null {
    const row = this.database.prepare(`${selectSteer} WHERE s.session_id = ? AND s.request_id = ?`).get(sessionId, requestId);
    if (!row) return null;
    if (row.request_hash !== hash) throw new StandaloneChatStoreError('请求编号已用于不同的追加内容', 409);
    return mapSteer(row);
  }

  private attachmentRow(sessionId: string, id: string): Row | undefined {
    return this.database.prepare(`
      SELECT * FROM standalone_chat_attachments WHERE session_id = ? AND id = ? AND size IS NOT NULL
      AND (turn_id IS NOT NULL OR steer_id IS NOT NULL OR created_at > ?)
    `).get(sessionId, id, draftCutoff());
  }

  private bindAttachments(sessionId: string, turnId: string | null, steerId: string | null, ids: string[]): void {
    if (ids.length === 0) return;
    if (new Set(ids).size !== ids.length) throw new StandaloneChatStoreError('聊天附件编号重复', 400);
    const rows = this.database.prepare(`
      UPDATE standalone_chat_attachments AS a SET turn_id = ?, steer_id = ?, position = requested.key
      FROM json_each(?) AS requested
      WHERE a.id = requested.value AND a.session_id = ? AND a.size IS NOT NULL
        AND a.turn_id IS NULL AND a.steer_id IS NULL AND a.created_at > ?
      RETURNING id, session_id, filename, size
    `).all(turnId, steerId, JSON.stringify(ids), sessionId, draftCutoff());
    if (rows.length !== ids.length || rows.some((row) => !this.files.getPath(fileKey(row), Number(row.size)))) {
      throw new StandaloneChatStoreError(ATTACHMENT_UNAVAILABLE, 409);
    }
  }

  private insertEvent<K extends TurnEventKind>(
    sessionId: string, turnId: string, kind: K, data: TurnEventData[K],
    { encoded = JSON.stringify(data), bytes = 0, truncated = false }:
      { encoded?: string; bytes?: number; truncated?: boolean } = {},
  ): TurnEvent<K> {
    const row = this.database.prepare(`
      UPDATE standalone_chat_turns
      SET last_seq = last_seq + 1, output_bytes = output_bytes + ?, truncated = MAX(truncated, ?)
      WHERE session_id = ? AND id = ? RETURNING last_seq
    `).get(bytes, Number(truncated), sessionId, turnId)!;
    const seq = Number(row.last_seq);
    this.database.prepare('INSERT INTO standalone_chat_events (session_id, turn_id, seq, kind, data) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, turnId, seq, kind, encoded);
    return { seq, sessionId, turnId, kind, data } as TurnEvent<K>;
  }

  private completeTurn(row: Row, input: FinishTurnInput): TurnEvent<'done'> {
    const sessionId = String(row.session_id);
    const turnId = String(row.id);
    const { status } = input;
    const completed = input.status === 'completed';
    const result = completed
      ? limitUtf8(input.finalText, MAX_FINAL_TEXT_BYTES)
      : limitUtf8(input.publicError?.trim() || TERMINAL_ERRORS[input.status], MAX_PUBLIC_ERROR_BYTES);
    const data = {
      status, finalText: completed ? result.text : null, publicError: completed ? null : result.text,
      truncated: Boolean(row.truncated) || result.truncated,
    };
    const now = nowIso();
    this.database.prepare(`
      UPDATE standalone_chat_turns SET status = ?, final_text = ?, public_error = ?, truncated = ?, finished_at = ?
      WHERE session_id = ? AND id = ?
    `).run(status, data.finalText, data.publicError, Number(data.truncated), now, sessionId, turnId);
    const event = this.insertEvent(sessionId, turnId, 'done', data);
    this.touchSession(sessionId, now);
    return event;
  }

  private removeDrafts(sql: string, ...parameters: string[]): number {
    return writeTransaction(this.database, () => {
      const rows = this.database.prepare(sql).all(...parameters);
      // 发送轮次和清理共用写锁，清理期间草稿无法被消费。
      for (const row of rows) this.files.remove(fileKey(row));
      return rows.length;
    });
  }
}

export const standaloneChatStore = new StandaloneChatStore();
