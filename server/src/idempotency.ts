import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const IDEMPOTENT_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 2000;

type IdempotencyEntry =
  | {
    state: 'in_flight';
    requestHash: string;
    createdAt: number;
  }
  | {
    state: 'completed';
    requestHash: string;
    statusCode: number;
    contentType?: string;
    payload: string;
    expiresAt: number;
  };

interface ActiveIdempotencyContext {
  cacheKey: string;
  requestHash: string;
}

const activeContextKey = Symbol('idempotencyContext');

type RequestWithIdempotency = FastifyRequest & {
  [activeContextKey]?: ActiveIdempotencyContext;
};

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

function hashRequest(req: FastifyRequest): string {
  const hash = createHash('sha256');
  hash.update(req.method);
  hash.update('\0');
  hash.update(req.url);
  hash.update('\0');
  if (Buffer.isBuffer(req.body)) {
    hash.update(req.body);
  } else if (typeof req.body === 'string') {
    hash.update(req.body);
  } else if (req.body !== undefined) {
    hash.update(stableStringify(req.body));
  }
  return hash.digest('hex');
}

function readIdempotencyKey(req: FastifyRequest): string | null | 'invalid' {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return null;
  if (Array.isArray(raw)) return 'invalid';
  const trimmed = raw.trim();
  if (!trimmed || !VALID_KEY_PATTERN.test(trimmed)) return 'invalid';
  return trimmed;
}

export function registerIdempotencyGuard(
  app: FastifyInstance,
  options: { ttlMs?: number; maxEntries?: number } = {},
): void {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const entries = new Map<string, IdempotencyEntry>();

  function pruneExpired(now: number): void {
    for (const [key, entry] of entries) {
      if (entry.state === 'completed' && entry.expiresAt <= now) {
        entries.delete(key);
      }
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!IDEMPOTENT_METHODS.has(req.method) || !req.url.startsWith('/api/')) return;
    const key = readIdempotencyKey(req);
    if (key === null) return;
    if (key === 'invalid') {
      return reply.code(400).send({
        error: 'Idempotency-Key 格式无效，须为 1-128 位可见 ASCII 字符',
        code: 'INVALID_IDEMPOTENCY_KEY',
      });
    }

    const now = Date.now();
    pruneExpired(now);

    const cacheKey = `${req.method}\0${req.url}\0${key}`;
    const requestHash = hashRequest(req);
    const existing = entries.get(cacheKey);

    if (existing) {
      if (existing.requestHash !== requestHash) {
        return reply.code(409).send({
          error: '相同的 Idempotency-Key 不能用于不同的请求内容',
          code: 'IDEMPOTENCY_KEY_REUSED',
        });
      }
      if (existing.state === 'in_flight') {
        return reply.code(409).send({
          error: '相同请求正在处理中，请勿重复提交',
          code: 'IDEMPOTENCY_IN_PROGRESS',
        });
      }
      if (existing.expiresAt > now) {
        reply.header('Idempotency-Replayed', 'true');
        if (existing.contentType) reply.type(existing.contentType);
        return reply.code(existing.statusCode).send(existing.payload);
      }
      entries.delete(cacheKey);
    }

    entries.set(cacheKey, { state: 'in_flight', requestHash, createdAt: now });
    (req as RequestWithIdempotency)[activeContextKey] = { cacheKey, requestHash };
  });

  app.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    const context = (req as RequestWithIdempotency)[activeContextKey];
    if (!context) return payload;
    delete (req as RequestWithIdempotency)[activeContextKey];

    const statusCode = reply.statusCode;
    // 5xx 或超时/限流错误不缓存，允许客户端使用同一幂等键重试。
    if (statusCode >= 500 || statusCode === 408 || statusCode === 429) {
      entries.delete(context.cacheKey);
      return payload;
    }

    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      const contentTypeHeader = reply.getHeader('content-type');
      const contentType = typeof contentTypeHeader === 'string' ? contentTypeHeader : undefined;
      entries.set(context.cacheKey, {
        state: 'completed',
        requestHash: context.requestHash,
        statusCode,
        contentType,
        payload: Buffer.isBuffer(payload) ? payload.toString('utf8') : payload,
        expiresAt: Date.now() + ttlMs,
      });
    } else {
      entries.delete(context.cacheKey);
    }
    return payload;
  });

  app.addHook('onResponse', async (req: FastifyRequest) => {
    const context = (req as RequestWithIdempotency)[activeContextKey];
    if (!context) return;
    delete (req as RequestWithIdempotency)[activeContextKey];
    const current = entries.get(context.cacheKey);
    if (current?.state === 'in_flight') {
      entries.delete(context.cacheKey);
    }
  });
}
