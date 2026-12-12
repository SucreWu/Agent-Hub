import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ATTACHMENT_SIZE_ERROR, AttachmentError, type UploadMetadata } from '../attachments.js';
import { isCliModel, isReasoningEffort } from '../types.js';
import type { Attachment, PageInput, SendSteerInput, SendTurnInput, Turn } from './contracts.js';
import { StandaloneChatService } from './service.js';
import { StandaloneChatStoreError, standaloneChatStore } from './store.js';

const SESSIONS = '/api/chatSessions';
const SESSION = `${SESSIONS}/:sessionId`;
const TURN = `${SESSION}/turns/:turnId`;
const ATTACHMENT = `${SESSION}/attachments/:attachmentId`;
const HEARTBEAT_MS = 15_000;
const DRAIN_TIMEOUT_MS = 10_000;

type SessionParams = { sessionId: string };
type TurnParams = SessionParams & { turnId: string };
type AttachmentParams = SessionParams & { attachmentId: string };
type PageQuery = { before?: unknown; limit?: unknown };

interface RouteDependencies {
  service: StandaloneChatService;
  assertLocal: (req: FastifyRequest, reply: FastifyReply) => void | FastifyReply;
  receiveBinary: <T>(req: FastifyRequest, reply: FastifyReply, payload: Readable,
    save: (stream: Readable, meta: UploadMetadata) => Promise<T>) => Promise<T>;
  sendFile: (reply: FastifyReply, attachment: Attachment, path: string, preview?: boolean) => Promise<FastifyReply>;
}

function badRequest(message: string): never {
  throw new StandaloneChatStoreError(message, 400);
}

function parseInteger(value: unknown, message: string): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    return badRequest(message);
  }
  return Number(value);
}

function parsePage({ before, limit }: PageQuery): PageInput {
  if (before !== undefined && (typeof before !== 'string' || !before)) return badRequest('分页游标无效');
  return { before, limit: limit === undefined ? undefined : parseInteger(limit, '分页大小必须为整数') };
}

function readSteerInput(body: unknown): SendSteerInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return badRequest('聊天请求必须是 JSON 对象');
  const { requestId, message, attachmentIds } = body as Record<string, unknown>;
  if (typeof requestId !== 'string' || !requestId.trim() || typeof message !== 'string' ||
      !Array.isArray(attachmentIds) || !attachmentIds.every((id) => typeof id === 'string' && id.trim())) {
    return badRequest('聊天请求编号、正文或附件编号无效');
  }
  if (!message.trim() && !attachmentIds.length) return badRequest('请输入文字或上传附件');
  return { requestId, message, attachmentIds };
}

function readTurnInput(body: unknown): SendTurnInput {
  const input = readSteerInput(body);
  const { model, reasoningEffort, kimiLocalTrustConfirmed } = body as Record<string, unknown>;
  if (model !== undefined && !isCliModel(model)) return badRequest('模型必须是无控制字符的单行文本');
  if (reasoningEffort !== undefined && !isReasoningEffort(reasoningEffort)) return badRequest('推理强度无效');
  if (kimiLocalTrustConfirmed !== undefined && typeof kimiLocalTrustConfirmed !== 'boolean') {
    return badRequest('本地信任确认必须为布尔值');
  }
  return { ...input, model, reasoningEffort, kimiLocalTrustConfirmed };
}

function requireAttachment(sessionId: string, attachmentId: string) {
  const file = standaloneChatStore.getAttachmentFile(sessionId, attachmentId);
  if (!file) throw new AttachmentError('找不到聊天附件文件', 404);
  return file;
}

function streamEvents(reply: FastifyReply, service: StandaloneChatService, turn: Turn, after: number,
  connections: Set<() => void>): void {
  const { raw } = reply;
  const { sessionId, id } = turn;
  let cursor = after;
  let terminalSeq = turn.finishedAt !== null ? turn.lastSeq : undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let drainTimeout: NodeJS.Timeout | undefined;
  let ended = false;

  function cleanup() {
    ended = true;
    unsubscribe();
    clearInterval(heartbeat);
    clearTimeout(drainTimeout);
    raw.removeListener('drain', onDrain);
    raw.removeListener('close', cleanup);
    raw.removeListener('finish', cleanup);
    raw.removeListener('error', abort);
    connections.delete(abort);
  }

  function abort() {
    cleanup();
    raw.destroy();
  }

  function write(text: string): boolean {
    if (raw.write(text)) return true;
    drainTimeout ??= setTimeout(abort, DRAIN_TIMEOUT_MS);
    drainTimeout.unref();
    return false;
  }

  function pump(): void {
    if (ended || raw.destroyed || drainTimeout) return;
    try {
      while (terminalSeq === undefined || cursor < terminalSeq) {
        const events = standaloneChatStore.listTurnEvents(sessionId, id, cursor);
        if (events.length === 0) break;
        for (const event of events) {
          cursor = event.seq;
          const writable = write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
          if (event.kind === 'done') terminalSeq = event.seq;
          if (!writable || event.kind === 'done') break;
        }
        if (drainTimeout) break;
      }
      if (terminalSeq !== undefined && cursor >= terminalSeq) {
        ended = true;
        unsubscribe();
        clearInterval(heartbeat);
        raw.end();
      }
    } catch (error) {
      reply.log.error({ err: error }, '读取独立聊天事件失败');
      abort();
    }
  }

  function onDrain() {
    if (ended) return;
    clearTimeout(drainTimeout);
    drainTimeout = undefined;
    pump();
  }

  // 先订阅、再按同一个序号游标补读。写入遇到背压时暂停读库，恢复后从游标继续。
  const unsubscribe = service.subscribe(id, (event) => {
    if (event.kind === 'done') terminalSeq = event.seq;
    pump();
  });
  connections.add(abort);
  raw.once('close', cleanup);
  raw.once('finish', cleanup);
  raw.once('error', abort);
  raw.on('drain', onDrain);
  reply.type('text/event-stream; charset=utf-8')
    .header('Cache-Control', 'no-store, no-transform')
    .header('X-Accel-Buffering', 'no');
  reply.hijack();
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) raw.setHeader(name, value);
  }
  raw.writeHead(200);
  write(': 心跳\n\n');
  heartbeat = setInterval(() => {
    if (!ended && !drainTimeout) write(': 心跳\n\n');
  }, HEARTBEAT_MS);
  heartbeat.unref();
  pump();
}

export function registerStandaloneChatRoutes(app: FastifyInstance, deps: RouteDependencies): void {
  const { service } = deps;
  const connections = new Set<() => void>();
  app.addHook('onRoute', (route) => { route.config = { ...route.config, cors: false }; });
  app.addHook('onRequest', async (req, reply) => deps.assertLocal(req, reply));
  app.addHook('preClose', async () => {
    for (const abort of connections) abort();
    await service.close();
  });
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof StandaloneChatStoreError) {
      return reply.code(error.statusCode).send({ error: error.message, ...(error.code && { code: error.code }) });
    }
    if (error instanceof AttachmentError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    if (error instanceof Fastify.errorCodes.FST_ERR_CTP_BODY_TOO_LARGE) {
      return reply.code(413).send({ error: ATTACHMENT_SIZE_ERROR });
    }
    throw error;
  });
  for (const url of [SESSIONS, `${SESSIONS}/*`]) app.options(url, async (_req, reply) => reply.code(204).send());

  app.get<{ Querystring: PageQuery }>(SESSIONS, async (req) => standaloneChatStore.listSessions(parsePage(req.query)));

  app.post<{ Body: { workerId?: unknown } }>(SESSIONS, async (req, reply) => {
    const workerId = req.body?.workerId;
    if (typeof workerId !== 'string' || !workerId.trim()) return badRequest('请选择有效的工人');
    return reply.code(201).send(service.createSession(workerId.trim()));
  });

  app.get<{ Params: SessionParams; Querystring: PageQuery }>(SESSION, async (req) => {
    const { sessionId } = req.params;
    const session = service.requireSession(sessionId);
    const turns = standaloneChatStore.listTurns(sessionId, parsePage(req.query));
    for (const turn of turns.items) {
      if (turn.status === 'running') turn.steerCapability = service.getTurnSteerCapability(sessionId, turn.id);
    }
    return { session, turns };
  });

  app.post<{ Params: SessionParams }>(`${SESSION}/turns`, async (req, reply) => {
    return reply.code(202).send(service.sendTurn(req.params.sessionId, readTurnInput(req.body)));
  });

  app.get<{ Params: TurnParams; Querystring: { after?: unknown } }>(`${TURN}/events`, { exposeHeadRoute: false },
    async (req, reply) => {
      const message = '事件序号必须为非负整数';
      const { after } = req.query;
      const lastId = req.headers['last-event-id'];
      const cursor = Math.max(after === undefined ? 0 : parseInteger(after, message),
        lastId === undefined || lastId === '' ? 0 : parseInteger(lastId, message));
      const turn = service.requireTurn(req.params.sessionId, req.params.turnId);
      streamEvents(reply, service, turn, cursor, connections);
    });

  app.post<{ Params: TurnParams }>(`${TURN}/stop`, async (req) => service.stopTurn(req.params.sessionId, req.params.turnId));

  app.post<{ Params: TurnParams }>(`${TURN}/steers`, async (req, reply) => {
    const { sessionId, turnId } = req.params;
    const steer = await service.steerTurn(sessionId, turnId, readSteerInput(req.body));
    if (steer.status === 'rejected') {
      return reply.code(409).send({ ...steer, error: steer.publicError, code: 'STEER_REJECTED' });
    }
    return steer;
  });

  app.post<{ Params: SessionParams }>(`${SESSION}/attachments`, async (req, reply) => {
    if (!(req.body instanceof Readable)) throw new AttachmentError('请以二进制流上传聊天附件', 415);
    const attachment = await deps.receiveBinary(req, reply, req.body,
      (stream, meta) => standaloneChatStore.uploadAttachment(req.params.sessionId, stream, meta));
    return reply.code(201).send(attachment);
  });

  app.get<{ Params: AttachmentParams }>(ATTACHMENT, async (req, reply) => {
    const file = requireAttachment(req.params.sessionId, req.params.attachmentId);
    return deps.sendFile(reply, file.attachment, file.filePath);
  });

  app.get<{ Params: AttachmentParams }>(`${ATTACHMENT}/preview`, async (req, reply) => {
    const file = requireAttachment(req.params.sessionId, req.params.attachmentId);
    return deps.sendFile(reply, file.attachment, file.filePath, true);
  });

  app.delete<{ Params: AttachmentParams }>(ATTACHMENT, async (req) => {
    const { sessionId, attachmentId } = req.params;
    if (!standaloneChatStore.getAttachment(sessionId, attachmentId)) throw new AttachmentError('找不到聊天附件', 404);
    if (!standaloneChatStore.deleteDraftAttachment(sessionId, attachmentId)) {
      throw new AttachmentError('只能删除尚未发送的聊天附件', 409);
    }
    return { ok: true };
  });
}
