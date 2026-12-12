export type ErrorCategory = 'QUOTA_EXHAUSTED' | 'RATE_LIMITED' | 'AUTH_EXPIRED' | 'TASK_ERROR';

export interface ClassifiedError {
  category: ErrorCategory;
  summary: string;
}

const QUOTA_SUMMARIES = {
  QUOTA_EXHAUSTED: '检测到额度耗尽',
  RATE_LIMITED: '触发临时限流 (429/RPM)',
} as const;

const QUOTA_MESSAGES = new Set<string>([
  ...Object.values(QUOTA_SUMMARIES),
  '检测到额度耗尽，请手动转派其他 CLI',
]);

/** 按持久化的完整分类摘要识别额度与限流。 */
export function isQuotaOrRateLimitMessage(message?: string | null): boolean {
  return typeof message === 'string' && QUOTA_MESSAGES.has(message);
}

const QUOTA_PATTERNS = [
  /insufficient[_\s-]?quota/i,
  /usage[_\s-]?limit/i,
  /quota[_\s-]?exceeded/i,
  /credit balance/i,
  /billing/i,
  /out of (usage|credits|quota)/i,
  /Prompt turn ended with reason:\s*failed/i,
  /额度耗尽|余额不足/,
];

const RATE_LIMIT_PATTERNS = [
  /\b429\b/,
  /too many requests/i,
  /rate[_\s-]?limit/i,
  /overloaded/i,
];

const AUTH_PATTERNS = [
  /\b401\b/,
  /unauthorized/i,
  /authentication required/i,
  /invalid api key/i,
  /not logged in/i,
  /login required/i,
];

export function classifyCliError(text: string): ClassifiedError {
  const sample = text.slice(-4000);
  if (AUTH_PATTERNS.some((re) => re.test(sample))) {
    return { category: 'AUTH_EXPIRED', summary: 'CLI 鉴权失败或登录已过期' };
  }
  if (QUOTA_PATTERNS.some((re) => re.test(sample))) {
    return { category: 'QUOTA_EXHAUSTED', summary: QUOTA_SUMMARIES.QUOTA_EXHAUSTED };
  }
  if (RATE_LIMIT_PATTERNS.some((re) => re.test(sample))) {
    return { category: 'RATE_LIMITED', summary: QUOTA_SUMMARIES.RATE_LIMITED };
  }
  return { category: 'TASK_ERROR', summary: '任务执行返回非零退出码' };
}
