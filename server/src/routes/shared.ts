import type { FastifyReply, FastifyRequest } from 'fastify';
import path from 'node:path';
import { hubEvents } from '../orchestrator.js';
import { displayManagedPath } from '../runtimePaths.js';
import { isObject } from '../siyuan.js';
import type { SubtaskRecord } from '../types.js';

const LOCAL_AUTHORITY = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

export class CreateInputError extends Error {}

export function publicSubtask(subtask: SubtaskRecord): SubtaskRecord {
  if (!subtask.worktreePath) return subtask;
  const worktreePath = displayManagedPath(subtask.worktreePath);
  return { ...subtask, worktreePath: path.win32.isAbsolute(worktreePath) ? null : worktreePath };
}

export function readCreateBody(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new CreateInputError('body 必须是 JSON 对象');
  return value;
}

export function readNonBlank(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new CreateInputError(`${field} 必须是非空白字符串`);
  }
  return value;
}

export function readOptionalString(value: unknown, field: string): string {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw new CreateInputError(`${field} 必须是字符串`);
  return value;
}

function isLocalSameOrigin(req: FastifyRequest): boolean {
  if (!LOCAL_AUTHORITY.test(req.host)) return false;
  const requestOrigin = URL.parse(`${req.protocol}://${req.host}`)?.origin;
  const { origin } = req.headers;
  return requestOrigin !== undefined && (origin === undefined || URL.parse(origin)?.origin === requestOrigin);
}

export function assertLocalSameOrigin(req: FastifyRequest, reply: FastifyReply, message: string) {
  if (!isLocalSameOrigin(req)) return reply.code(403).send({ ok: false, error: message });
  reply.header('Cache-Control', 'no-store');
}

export function emitTaskUpdated(taskId: string): void {
  hubEvents.emit('event', { type: 'task_updated', payload: { taskId }, ts: new Date().toISOString() });
}
