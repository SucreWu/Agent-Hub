import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import { HUB_ROOT, ProposalStoreError, RepoStoreError, SupervisorStoreError } from './db.js';
import { registerIdempotencyGuard } from './idempotency.js';
import { ChatRequestError, hubEvents } from './orchestrator.js';
import { receiveBinaryAttachment, registerAttachmentRoutes, sendAttachment } from './routes/attachments.js';
import { registerOverviewRoutes } from './routes/overview.js';
import { registerRepoRoutes } from './routes/repos.js';
import { assertLocalSameOrigin, CreateInputError } from './routes/shared.js';
import { registerSiyuanRoutes } from './routes/siyuan.js';
import { registerTaskActionRoutes, registerTaskBaseRoutes } from './routes/tasks.js';
import { registerWorkerRoutes } from './routes/workers.js';
import { registerStandaloneChatRoutes } from './standaloneChat/routes.js';
import { StandaloneChatService, type StandaloneChatServiceOptions } from './standaloneChat/service.js';

export { recoverApplication } from './recoverApplication.js';

const CREATE_ROUTES = new Set(['/api/repos', '/api/tasks', '/api/workers']);

export async function registerApplication(
  app: FastifyInstance,
  options: { port: number; standaloneChat?: StandaloneChatServiceOptions },
): Promise<void> {
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS') return;
    const pathname = req.url.startsWith('/') ? req.url.split('?', 1)[0] : URL.parse(req.url)?.pathname;
    if (pathname === '/api/health') return;
    if (pathname?.startsWith('/api/') || req.routeOptions.url?.startsWith('/api/')) {
      return assertLocalSameOrigin(req, reply, '仅允许从本机同源访问 API');
    }
  });
  await app.register(registerApplicationRoutes, options);
}

// 同源钩子安装在父级实例，覆盖启动入口已注册的 CLI 模型接口，业务路由仍使用原有封装作用域。
Object.assign(registerApplication, { [Symbol.for('skip-override')]: true });

async function registerApplicationRoutes(
  app: FastifyInstance,
  { port, standaloneChat }: { port: number; standaloneChat?: StandaloneChatServiceOptions },
): Promise<void> {
  await app.register(cors, { origin: true });
  await app.register(websocket);

  await app.register(async (chatApi) => {
    registerStandaloneChatRoutes(chatApi, {
      service: new StandaloneChatService(standaloneChat),
      assertLocal: (req, reply) => {
        const message = '仅允许从本机同源访问独立聊天';
        const crossOrigin = String(req.headers['sec-fetch-site'] ?? '').split(',').some((site) => {
          const value = site.trim().toLowerCase();
          return value === 'cross-site' || value === 'same-site';
        });
        if (crossOrigin) {
          return reply.code(403).send({ ok: false, error: message });
        }
        return assertLocalSameOrigin(req, reply, message);
      },
      receiveBinary: receiveBinaryAttachment,
      sendFile: sendAttachment,
    });
  });
  registerIdempotencyGuard(app);

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof CreateInputError) return reply.code(400).send({ error: error.message });
    if (req.method === 'POST' && req.routeOptions.url && CREATE_ROUTES.has(req.routeOptions.url) &&
        error instanceof Error && 'code' in error) {
      if (error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
          error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        return reply.code(400).send({ error: 'body 必须是有效的 JSON 对象' });
      }
    }
    if (error instanceof ChatRequestError) {
      return reply.code(error.statusCode).send({ error: error.message, ...(error.code && { code: error.code }) });
    }
    if (error instanceof SupervisorStoreError || error instanceof ProposalStoreError || error instanceof RepoStoreError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    throw error;
  });

  await app.register(async (settingsApi) => {
    registerSiyuanRoutes(settingsApi);
  });

  registerOverviewRoutes(app, port);
  registerRepoRoutes(app);
  registerWorkerRoutes(app);

  registerTaskBaseRoutes(app);
  await app.register(async (attachmentApi) => {
    registerAttachmentRoutes(attachmentApi, assertLocalSameOrigin);
  });
  registerTaskActionRoutes(app);

  // 实时推送事件
  app.get('/ws', {
    websocket: true,
    onRequest: async (req, reply) => assertLocalSameOrigin(req, reply, '仅允许从本机同源建立 WebSocket 连接'),
  }, (socket) => {
    const listener = (evt: unknown) => {
      try {
        socket.send(JSON.stringify(evt));
      } catch {
        // 已关闭的连接无需重发
      }
    };
    hubEvents.on('event', listener);
    socket.on('close', () => {
      hubEvents.off('event', listener);
    });
  });

  // 提供已构建的前端页面
  const webDistDir = path.join(HUB_ROOT, 'web', 'dist');
  if (fs.existsSync(webDistDir)) {
    await app.register(fastifyStatic, { root: webDistDir, prefix: '/' });
    app.setNotFoundHandler((_req, reply) => reply.sendFile('index.html'));
  }
}
