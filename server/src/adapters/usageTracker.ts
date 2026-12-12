import type {
  CliCreditsInfo, CliLocalUsageStats, CliUsageResponse, CliUsageSummary, EngineType, QuotaWindow, WorkerProfile,
} from '../types.js';
import { asRecord, asText } from './cliSupport.js';
import { readCliCommand, withCodexProbe } from './cliProbe.js';

type Quota = Pick<CliUsageSummary, 'windows' | 'planType' | 'credits'>;
type Snapshot = Omit<CliUsageSummary, 'workerIds' | 'localStats'>;
const ttl = 30_000;
const cache = new Map<EngineType, { workerId: string; expires: number; snapshot: Promise<Snapshot> }>();
const lastExhausted = new Map<EngineType, Map<string | undefined, string>>();

function resetTime(value: unknown): string | null {
  const timestamp = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value)
    : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > 8.64e15) return null;
  return new Date(timestamp).toISOString();
}

function credits(value: unknown): CliCreditsInfo | null {
  const data = asRecord(value);
  if (!data || typeof data.hasCredits !== 'boolean' || typeof data.unlimited !== 'boolean') return null;
  return { hasCredits: data.hasCredits, unlimited: data.unlimited, balance: asText(data.balance) ?? null };
}

export function parseCodexQuota(payload: unknown): Quota {
  const data = asRecord(payload);
  const primary = asRecord(data?.rateLimits);
  const groups = Object.entries(asRecord(data?.rateLimitsByLimitId) ?? {});
  // 聚合快照和命名池可能引用同一个额度池。
  const mainId = asText(primary?.limitId) ?? 'codex';
  if (primary && !groups.some(([id]) => id === mainId)) groups.unshift([mainId, primary]);
  const windows: QuotaWindow[] = [];
  let planType = asText(primary?.planType) ?? null;
  let creditInfo = credits(primary?.credits);
  for (const [id, value] of groups) {
    const pool = asRecord(value);
    planType ??= asText(pool?.planType) ?? null;
    creditInfo ??= credits(pool?.credits);
    for (const key of ['primary', 'secondary'] as const) {
      const window = asRecord(pool?.[key]);
      if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) continue;
      const usedPercent = Math.max(0, Math.min(100, window.usedPercent));
      const minutes = typeof window.windowDurationMins === 'number' ? window.windowDurationMins : null;
      let label = key === 'primary' ? '主窗口' : '次窗口';
      if (minutes && minutes > 0) {
        label = minutes % 1440 === 0 ? `${minutes / 1440} 天窗口`
          : minutes % 60 === 0 ? `${minutes / 60} 小时窗口` : `${minutes} 分钟窗口`;
      }
      windows.push({ label: groups.length > 1 ? `${asText(pool?.limitName) || id} · ${label}` : label,
        usedPercent, remainingPercent: Math.round(100 - usedPercent), resetsAt: resetTime(window.resetsAt), windowDurationMins: minutes });
    }
  }
  return { windows, planType, credits: creditInfo };
}

export function parseAgyQuota(payload: unknown): Quota {
  const data = asRecord(asRecord(asRecord(payload)?.command)?.data);
  const windows: QuotaWindow[] = [];
  for (const group of Array.isArray(data?.groups) ? data.groups : []) {
    const pool = asRecord(group);
    for (const item of Array.isArray(pool?.buckets) ? pool.buckets : []) {
      const bucket = asRecord(item);
      const fraction = bucket?.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const remaining = Number((fraction * 100).toFixed(3));
      const label = [asText(pool?.name), asText(bucket?.name) || asText(bucket?.window) || asText(bucket?.id)]
        .filter(Boolean).join(' · ');
      windows.push({ label: label || '模型配额', remainingPercent: remaining, usedPercent: Number((100 - remaining).toFixed(3)),
        resetsAt: resetTime(bucket?.reset_time) });
    }
  }
  return { windows };
}

async function probeQuota(worker: WorkerProfile): Promise<Quota> {
  if (worker.engine === 'codex') {
    return withCodexProbe(worker, async (call) => parseCodexQuota(await call('account/rateLimits/read', {})));
  }
  const raw = await readCliCommand(worker, ['usage', '--json']);
  return parseAgyQuota(JSON.parse(raw));
}

let probe = probeQuota;
let clock = Date.now;

async function readSnapshot(worker: WorkerProfile, singleInstance: boolean): Promise<Snapshot> {
  const { engine } = worker;
  const failures = lastExhausted.get(engine);
  const lastQuotaErrorAt = failures?.get(worker.id) ?? (singleInstance ? failures?.get(undefined) : null) ?? null;
  const fetchedAt = new Date(clock()).toISOString();
  const fallback: Snapshot = { engine, fetchedAt, lastQuotaErrorAt, windows: [],
    ...(lastQuotaErrorAt && { quotaWorkerId: worker.id }),
    quotaStatus: lastQuotaErrorAt ? 'exhausted' : 'unavailable',
    remainingSummary: lastQuotaErrorAt ? '最近一次执行报告额度耗尽，当前余额未知。' : '该 CLI 未提供无头配额查询，以下为本地调用统计。' };
  if (engine !== 'codex' && engine !== 'agy') return fallback;
  fallback.quotaWorkerId = worker.id;
  try {
    const quota = await probe(worker);
    const left = quota.windows.flatMap((window) => window.remainingPercent ?? []);
    if (!left.length) {
      if (quota.credits?.unlimited || quota.credits?.hasCredits) {
        return { ...fallback, ...quota, quotaStatus: 'available', remainingSummary: quota.credits.unlimited ? '无限 Credits' : '账户有可用 Credits' };
      }
      return { ...fallback, ...quota, remainingSummary: 'CLI 未返回可读取的配额窗口，当前余额未知。' };
    }
    const minimum = Math.min(...left);
    return { ...fallback, ...quota, quotaStatus: minimum === 0 ? 'exhausted' : minimum <= 15 ? 'partial' : 'available',
      remainingSummary: `窗口最低剩余 ${minimum}%` };
  } catch {
    // CLI 的原始错误可能含账户信息，只公开查询状态。
    return { ...fallback, remainingSummary: '未能读取当前余额，请检查 CLI 登录状态后刷新。', error: '配额查询失败' };
  }
}

export function invalidateCliUsageCache(engine?: EngineType): void {
  if (engine) cache.delete(engine);
  else cache.clear();
}

export function markCliQuotaExhausted(engine: EngineType, _reason?: string, workerId?: string): void {
  const failures = lastExhausted.get(engine) ?? new Map<string | undefined, string>();
  failures.set(workerId, new Date(clock()).toISOString());
  lastExhausted.set(engine, failures);
  invalidateCliUsageCache(engine);
}

export async function getCliUsage(workers: readonly WorkerProfile[], localStats: Record<EngineType, CliLocalUsageStats>,
  options: { forceRefresh?: boolean } = {}): Promise<CliUsageResponse> {
  const engines = [...new Set(workers.map((worker) => worker.engine))];
  const items = await Promise.all(engines.map(async (engine) => {
    const instances = workers.filter((worker) => worker.engine === engine);
    const representative = instances.find((worker) => worker.status === 'AVAILABLE') ?? instances[0];
    let entry = cache.get(engine);
    if (!entry || entry.workerId !== representative.id || options.forceRefresh || entry.expires <= clock()) {
      entry = { workerId: representative.id, expires: clock() + ttl, snapshot: readSnapshot(representative, instances.length === 1) };
      cache.set(engine, entry);
    }
    return { ...await entry.snapshot, workerIds: instances.map(({ id }) => id), localStats: localStats[engine] };
  }));
  return { fetchedAt: new Date(clock()).toISOString(), items };
}

export function resetCliUsageForTest(probeForTest = probeQuota, clockForTest = Date.now): void {
  cache.clear();
  lastExhausted.clear();
  probe = probeForTest;
  clock = clockForTest;
}
