import { open } from 'node:fs/promises';
import { finished, PassThrough, Readable } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  ATTACHMENT_BODY_LIMIT, ATTACHMENT_SIZE_ERROR, TEMP_ATTACHMENT_EXPIRED, AttachmentError, attachmentMetadata,
  deleteAttachment, deleteChatDraft, deleteTempAttachment, getTempAttachment, promoteTempAttachment, saveAttachment,
  saveAttachmentStream, saveChatAttachmentStream, saveTempAttachment, saveTempAttachmentStream,
} from '../attachments.js';
import { store } from '../db.js';
import { rasterMatches } from '../standaloneChat/service.js';
import { rasterMimeTypes, requireChatAttachment, resolveChatFile } from '../supervisorChat.js';
import { openFileInSystem } from '../systemOpen.js';
import type { TaskAttachment } from '../types.js';

function readBinaryAttachmentMeta(req: FastifyRequest) {
  const { headers } = req;
  try {
    return {
      filename: decodeURIComponent(String(headers['x-attachment-filename'] ?? '')),
      mimeType: decodeURIComponent(String(headers['x-attachment-mime-type'] ?? '')),
      contentLength: headers['content-length'] === undefined ? undefined : Number(headers['content-length']),
    };
  } catch {
    throw new AttachmentError('附件文件名或 MIME 类型请求头编码无效', 400);
  }
}

export async function receiveBinaryAttachment<T>(
  req: FastifyRequest,
  reply: FastifyReply,
  payload: Readable,
  save: (stream: Readable, meta: ReturnType<typeof readBinaryAttachmentMeta>) => Promise<T>,
): Promise<T> {
  const stream = new PassThrough();
  // 销毁写入流时保留 HTTP 连接，让客户端收到超限或写入错误响应。
  const stopWatching = finished(payload, (error) => {
    if (error) stream.destroy(error);
  });
  try {
    const meta = readBinaryAttachmentMeta(req);
    payload.pipe(stream);
    return await save(stream, meta);
  } catch (error) {
    if (!payload.readableEnded) reply.header('Connection', 'close');
    throw error;
  } finally {
    payload.unpipe(stream);
    stopWatching();
    stream.destroy();
  }
}

export async function sendAttachment(
  reply: FastifyReply, attachment: Pick<TaskAttachment, 'mimeType' | 'filename'>, filePath: string, preview = false,
) {
  if (preview && !rasterMimeTypes.has(attachment.mimeType)) {
    throw new AttachmentError('仅支持栅格图片预览', 415);
  }
  const file = await open(filePath, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new AttachmentError('找不到附件文件', 404);
    throw error;
  });
  try {
    if (preview) {
      const header = Buffer.alloc(12);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (!rasterMatches(attachment.mimeType, header.subarray(0, bytesRead))) {
        throw new AttachmentError('附件内容与声明的图片格式不一致', 415);
      }
    }
    const filename = encodeURIComponent(attachment.filename).replace(/['()*]/g, (char) =>
      '%' + char.charCodeAt(0).toString(16).toUpperCase()
    );
    return reply
      .type(attachment.mimeType)
      .header('Content-Disposition', (preview ? 'inline' : 'attachment') + "; filename*=UTF-8''" + filename)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'no-store')
      .send(file.createReadStream({ start: 0 }));
  } catch (error) {
    await file.close();
    throw error;
  }
}

function readTempId(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'tempId' in body && typeof body.tempId === 'string') return body.tempId;
  return undefined;
}

export function registerAttachmentRoutes(
  app: FastifyInstance,
  assertLocalSameOrigin: (req: FastifyRequest, reply: FastifyReply, message: string) => FastifyReply | void,
): void {
  const localAttachmentsOnly = async (req: FastifyRequest, reply: FastifyReply) =>
    assertLocalSameOrigin(req, reply, '仅允许从本机同源访问临时附件和系统打开接口');
  const localChatAttachmentsOnly = async (req: FastifyRequest, reply: FastifyReply) =>
    assertLocalSameOrigin(req, reply, '仅允许从本机同源访问聊天附件');

  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof AttachmentError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    if (error instanceof Fastify.errorCodes.FST_ERR_CTP_BODY_TOO_LARGE) {
      return reply.code(413).send({ error: ATTACHMENT_SIZE_ERROR });
    }
    throw error;
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/attachments', {
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  }, async (req, reply) => {
    const { id } = req.params;
    if (!store.getTask(id)) throw new AttachmentError('找不到任务', 404);
    if (req.body instanceof Readable) {
      const attachment = await receiveBinaryAttachment(req, reply, req.body,
        (stream, meta) => saveAttachmentStream(id, stream, meta));
      return reply.code(201).send(attachmentMetadata(attachment));
    }
    const tempId = readTempId(req.body);
    const attachment = tempId === undefined
      ? await saveAttachment(id, req.body)
      : await promoteTempAttachment(id, tempId);
    return reply.code(201).send(attachmentMetadata(attachment));
  });

  type ChatAttachmentParams = { id: string; attachmentId: string };
  const chatAttachments = '/api/tasks/:id/chatAttachments';
  const chatAttachment = chatAttachments + '/:attachmentId';

  app.post<{ Params: { id: string } }>(chatAttachments, {
    onRequest: localChatAttachmentsOnly,
  }, async (req, reply) => {
    if (!(req.body instanceof Readable)) throw new AttachmentError('请以二进制流上传聊天附件', 415);
    const metadata = await receiveBinaryAttachment(req, reply, req.body,
      (stream, meta) => saveChatAttachmentStream(req.params.id, stream, meta));
    return reply.code(201).send(metadata);
  });

  app.get<{ Params: ChatAttachmentParams }>(chatAttachment, {
    onRequest: localChatAttachmentsOnly,
  }, (req, reply) => {
    const attachment = requireChatAttachment(req.params.id, req.params.attachmentId);
    return sendAttachment(reply, attachment, resolveChatFile(attachment));
  });

  app.get<{ Params: ChatAttachmentParams }>(chatAttachment + '/preview', {
    onRequest: localChatAttachmentsOnly,
  }, (req, reply) => {
    const attachment = requireChatAttachment(req.params.id, req.params.attachmentId);
    return sendAttachment(reply, attachment, resolveChatFile(attachment), true);
  });

  app.delete<{ Params: ChatAttachmentParams }>(chatAttachment, {
    onRequest: localChatAttachmentsOnly,
  }, (req) => {
    const { id, attachmentId } = req.params;
    requireChatAttachment(id, attachmentId);
    if (!deleteChatDraft(id, attachmentId)) throw new AttachmentError('只能删除尚未发送的聊天附件', 409);
    return { ok: true };
  });

  app.post('/api/attachments/temp', {
    onRequest: localAttachmentsOnly,
    bodyLimit: ATTACHMENT_BODY_LIMIT,
  }, async (req, reply) => {
    const metadata = req.body instanceof Readable
      ? await receiveBinaryAttachment(req, reply, req.body, saveTempAttachmentStream)
      : await saveTempAttachment(req.body);
    return reply.code(201).send(metadata);
  });

  app.post<{ Params: { tempId: string } }>('/api/attachments/temp/:tempId/open', {
    onRequest: localAttachmentsOnly,
  }, async (req) => {
    const attachment = getTempAttachment(req.params.tempId);
    if (!attachment) throw new AttachmentError(TEMP_ATTACHMENT_EXPIRED, 404);
    await openFileInSystem(attachment.filePath, attachment.filename);
    return { ok: true };
  });

  app.delete<{ Params: { tempId: string } }>('/api/attachments/temp/:tempId', {
    onRequest: localAttachmentsOnly,
  }, async (req) => {
    await deleteTempAttachment(req.params.tempId);
    return { ok: true };
  });

  app.post<{ Params: { attachmentId: string } }>('/api/attachments/:attachmentId/open', {
    onRequest: localAttachmentsOnly,
  }, async (req) => {
    const attachment = store.getAttachment(req.params.attachmentId);
    if (!attachment) throw new AttachmentError('找不到附件', 404);
    await openFileInSystem(attachment.filePath, attachment.filename);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id/attachments', async (req) => {
    const { id } = req.params;
    if (!store.getTask(id)) throw new AttachmentError('找不到任务', 404);
    return store.listAttachments(id).map(attachmentMetadata);
  });

  app.get<{ Params: { attachmentId: string } }>('/api/attachments/:attachmentId', async (req, reply) => {
    const attachment = store.getAttachment(req.params.attachmentId);
    if (!attachment) throw new AttachmentError('找不到附件', 404);
    return sendAttachment(reply, attachment, attachment.filePath);
  });

  app.delete<{ Params: { attachmentId: string } }>('/api/attachments/:attachmentId', async (req) => {
    const attachment = store.getAttachment(req.params.attachmentId);
    if (!attachment) throw new AttachmentError('找不到附件', 404);
    deleteAttachment(attachment);
    return { ok: true };
  });
}
