import { once } from 'node:events';
import type { Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { acquireInstanceGuard } from './instanceGuard.js';
import { isCliModel, isReasoningEffort } from './types.js';

async function registerCliModels(app: FastifyInstance) {
  const [{ store, ProposalStoreError }, catalog, usage, { hubEvents, requestModelConfig }, { publicSubtask }] = await Promise.all([
    import('./db.js'), import('./adapters/modelCatalog.js'), import('./adapters/usageTracker.js'), import('./orchestrator.js'),
    import('./routes/shared.js'),
  ]);
  app.get('/api/cli/models', async () => catalog.getCliModelCatalog());
  hubEvents.on('event', (event) => {
    if (event.type === 'workers_updated') usage.invalidateCliUsageCache();
  });
  // 在设置插件的同一个封装作用域内注册用量接口，复用本机同源校验与缓存策略。
  app.addHook('onRoute', function (route) {
    if (route.method === 'POST' && route.url === '/api/workers') {
      // 保存的命令在目录和额度查询时会启动，工人设置仅接受来自本机同源页面的更改。
      route.onRequest = async (req, reply) => {
        const origin = req.headers.origin;
        if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.host) ||
            (origin !== undefined && URL.parse(origin)?.origin !== URL.parse(`${req.protocol}://${req.host}`)?.origin)) {
          return reply.code(403).send({ error: '仅允许从本机同源修改工人设置' });
        }
      };
      return;
    }
    if (route.method === 'GET' && route.url === '/api/settings') {
      this.get<{ Querystring: { refresh?: string } }>('/api/cli/usage', async (req) =>
        usage.getCliUsage(store.listWorkers(), store.getLocalUsageStatsByEngine(), {
          forceRefresh: req.query.refresh === '1' || req.query.refresh === 'true',
        }));
      return;
    }
    const isAssignment = route.method === 'PATCH' && route.url === '/api/subtasks/:subtaskId';
    const isConversation = route.method === 'POST' && ['/api/tasks/:id/chat', '/api/tasks/:id/plan'].includes(route.url);
    if (!isAssignment && !isConversation) return;
    const original = route.handler;
    route.handler = function (req, reply) {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { model, reasoningEffort } = body;
      if (model === undefined && reasoningEffort === undefined) return original.call(this, req, reply);
      if (model !== undefined && !isCliModel(model)) throw new ProposalStoreError('模型必须是无控制字符的单行文本', 400);
      if (reasoningEffort !== undefined && !isReasoningEffort(reasoningEffort)) throw new ProposalStoreError('推理强度无效', 400);
      const config = { model: model?.trim(), reasoningEffort };
      if (isConversation) {
        // 保留原路由对投递模式、附件和活动轮次的校验，覆写仅在此次请求内可见。
        return requestModelConfig.run(config, () => original.call(this, req, reply));
      }
      const { subtaskId } = req.params as { subtaskId: string };
      const subtask = store.getSubtask(subtaskId);
      if (!subtask) throw new ProposalStoreError('找不到子任务', 404);
      const { workerId, proposalVersion } = body;
      if (workerId !== undefined && (typeof workerId !== 'string' || !workerId.trim())) {
        throw new ProposalStoreError('请选择有效的执行实例', 400);
      }
      if (store.getTask(subtask.taskId)?.status === 'PENDING_APPROVAL') {
        if (typeof proposalVersion !== 'number' || !Number.isSafeInteger(proposalVersion) || proposalVersion < 1) {
          throw new ProposalStoreError('请携带有效的方案版本，刷新后重试', 409);
        }
        store.updatePendingSubtaskConfig(subtask.taskId, proposalVersion, subtaskId, { ...config, workerId });
      } else {
        if (workerId !== undefined) throw new ProposalStoreError('仅待审方案可以在此更换执行实例', 409);
        store.updateSubtaskModelConfig(subtaskId, config);
      }
      hubEvents.emit('event', { type: 'task_updated', payload: { taskId: subtask.taskId }, ts: new Date().toISOString() });
      return reply.send(publicSubtask(store.getSubtask(subtaskId)!));
    };
  });
  return () => { void catalog.initCliModelCatalog(store.listWorkers()); };
}

async function start(): Promise<void> {
  const guard = acquireInstanceGuard();
  const { default: Fastify } = await import('fastify');
  const app = Fastify({ logger: false });
  // 同一个监听套接字贯穿启动和服务期。恢复前拒绝连接，包括 WebSocket 握手。
  const rejectConnection = (socket: Socket) => socket.destroy();
  app.server.prependListener('connection', rejectConnection);
  try {
    app.server.listen({ host: '127.0.0.1', port: Number(process.env.PORT || 3890) });
    await once(app.server, 'listening');
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('无法取得实际监听端口');

    const [{ registerApplication, recoverApplication }, publishRecord] = await Promise.all([
      import('./application.js'),
      guard.prepareRecord(address.port),
    ]);
    const loadModels = await registerCliModels(app);
    await app.register(registerApplication, { port: address.port });
    await app.ready();
    await recoverApplication();
    loadModels();
    publishRecord();
    app.server.off('connection', rejectConnection);
    console.log(`Agent Hub 已启动：http://127.0.0.1:${address.port}`);
  } catch (error) {
    app.server.close();
    app.server.closeAllConnections();
    guard.release();
    throw error;
  }
}

try {
  await start();
} catch (error) {
  console.error('Agent Hub 启动失败', error);
  process.exit(1);
}
