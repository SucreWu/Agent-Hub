import type { FastifyInstance } from 'fastify';
import { store } from '../db.js';
import { hubEvents } from '../orchestrator.js';
import { isObject } from '../siyuan.js';
import { isCliModel, isReasoningEffort } from '../types.js';
import { notifyWorkerChanged } from '../workerSlots.js';
import { CreateInputError, readCreateBody, readNonBlank, readOptionalString } from './shared.js';

function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

function readWorkerInput(value: unknown): Parameters<typeof store.upsertWorker>[0] {
  const body = readCreateBody(value);
  const id = readNonBlank(body.id, 'id');
  const name = readNonBlank(body.name, 'name');
  const {
    engine, permission, maxConcurrency, model = '', reasoningEffort, extraArgs = [], envVars = {}, status,
  } = body;
  if (engine !== 'codex' && engine !== 'kimi' && engine !== 'agy' && engine !== 'custom') {
    throw new CreateInputError('engine 仅支持 codex、kimi、agy 或 custom');
  }
  if (permission !== 'read-only' && permission !== 'workspace-write') {
    throw new CreateInputError('permission 仅支持 read-only 或 workspace-write');
  }
  if (typeof maxConcurrency !== 'number' || !Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new CreateInputError('maxConcurrency 必须是正安全整数');
  }
  const commandPath = engine === 'agy'
    ? readOptionalString(body.commandPath, 'commandPath')
    : readNonBlank(body.commandPath, 'commandPath');
  if (!isCliModel(model)) throw new CreateInputError('model 必须是无控制字符的单行字符串');
  if (reasoningEffort !== undefined && !isReasoningEffort(reasoningEffort)) {
    throw new CreateInputError('reasoningEffort 必须是有效的推理强度');
  }
  if (!Array.isArray(extraArgs) || !extraArgs.every((arg) => typeof arg === 'string')) {
    throw new CreateInputError('extraArgs 必须是字符串数组');
  }
  if (!isStringRecord(envVars)) throw new CreateInputError('envVars 必须是值均为字符串的对象');
  const systemPrompt = readOptionalString(body.systemPrompt, 'systemPrompt');
  if (status !== undefined && status !== 'AVAILABLE' && status !== 'AUTH_EXPIRED' && status !== 'DISABLED') {
    throw new CreateInputError('status 必须是有效的工人状态');
  }
  return {
    id, name, engine, commandPath, model, reasoningEffort, permission, maxConcurrency,
    extraArgs, envVars, systemPrompt, status,
  };
}

export function registerWorkerRoutes(app: FastifyInstance): void {
  app.get('/api/workers', async () => store.listWorkers());
  app.post('/api/workers', async (req) => {
    const saved = store.upsertWorker(readWorkerInput(req.body));
    notifyWorkerChanged(saved.id);
    hubEvents.emit('event', { type: 'workers_updated', payload: store.listWorkers(), ts: new Date().toISOString() });
    return saved;
  });
  app.post('/api/workers/:id/reset', async (req) => {
    const { id } = req.params as { id: string };
    store.updateWorkerStatus(id, 'AVAILABLE', null);
    notifyWorkerChanged(id);
    const workers = store.listWorkers();
    hubEvents.emit('event', { type: 'workers_updated', payload: workers, ts: new Date().toISOString() });
    return { ok: true };
  });
}
