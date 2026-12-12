import type { CliUsageResponse, CliUsageSummary, QuotaWindow, WorkerProfile } from './api';

interface UsagePanelProps {
  workers: WorkerProfile[];
  usage: CliUsageResponse | null;
  loading: boolean;
  error: string;
  onRefresh: (force?: boolean) => void;
}

const engineNames = { codex: 'Codex', kimi: 'Kimi', agy: 'Antigravity', custom: '自定义 CLI' };
const statusLabels = { available: '充足', partial: '偏低', exhausted: '已耗尽', unavailable: '仅本地统计' };
const number = new Intl.NumberFormat('zh-CN');
const compactNumber = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

function Timestamp({ value }: { value: string }) {
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? <time dateTime={value}>{dateTime.format(time)}</time> : <>未知</>;
}

function RemainingWindow({ window }: { window: QuotaWindow }) {
  const percent = window.remainingPercent;
  return (
    <div className="usage-window">
      <div className="usage-line"><span>{window.label}</span><strong>{percent === null ? '未知' : `${percent}%`}</strong></div>
      {percent !== null && (
        <div className="usage-bar" data-level={percent === 0 ? 'exhausted' : percent <= 15 ? 'partial' : 'available'}
          role="meter" aria-label={`${window.label}剩余用量`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <span style={{ width: `${percent}%` }} />
        </div>
      )}
      {window.resetsAt && <p>重置时间 <Timestamp value={window.resetsAt} /></p>}
      {window.detail && <p>{window.detail}</p>}
    </div>
  );
}

function UsageCard({ item, workers }: { item: CliUsageSummary; workers: WorkerProfile[] }) {
  const { localStats: stats, credits } = item;
  const quotaWorker = workers.find((worker) => worker.id === item.quotaWorkerId);
  return (
    <article className="usage-card" aria-label={engineNames[item.engine]}>
      <header className="usage-card-header">
        <div className="usage-line">
          <h2>{engineNames[item.engine]}</h2>
          <span className="usage-status" data-status={item.quotaStatus}>{statusLabels[item.quotaStatus]}</span>
        </div>
        {item.planType && <p>套餐 · {item.planType}</p>}
        <div className="usage-workers">{item.workerIds.map((id) => (
          <span key={id} title={id}>{workers.find((worker) => worker.id === id)?.name || id}</span>
        ))}</div>
      </header>
      <div className="usage-quota">
        {item.quotaWorkerId && <p className="usage-detail">配额来源实例 · {quotaWorker?.name && `${quotaWorker.name} · `}{item.quotaWorkerId}</p>}
        {item.windows.length ? item.windows.map((window, index) => (
          <RemainingWindow key={`${window.label}-${index}`} window={window} />
        )) : <p>{item.remainingSummary}</p>}
        {credits && <p>Credits · {credits.unlimited ? '无限' : credits.balance ?? (credits.hasCredits ? '有可用额度' : '无可用额度')}</p>}
        {item.error && item.error !== item.remainingSummary && <p className="usage-detail">{item.error}</p>}
        {item.lastQuotaErrorAt && <p className="usage-detail">最近额度耗尽 <Timestamp value={item.lastQuotaErrorAt} /></p>}
      </div>
      <section className="usage-local">
        <h3>引擎本地累计</h3>
        <dl>
          <div><dt>调用次数</dt><dd>{number.format(stats.totalRuns)}</dd></div>
          <div><dt>输入 Token</dt><dd>{number.format(stats.totalInputTokens)}</dd></div>
          <div><dt>缓存命中 Token</dt><dd>{number.format(stats.totalCachedInputTokens)}</dd></div>
          <div><dt>输出 Token</dt><dd>{number.format(stats.totalOutputTokens)}</dd></div>
        </dl>
        {stats.byModel.length > 0 && (
          <div className="usage-model-table">
            <table aria-label={`${engineNames[item.engine]} 按模型统计`}>
              <thead><tr><th>模型</th><th>调用</th><th>输入</th><th>缓存命中</th><th>输出</th></tr></thead>
              <tbody>{stats.byModel.map((row) => (
                <tr key={row.model}>
                  <th scope="row">{row.model || '默认'}</th><td>{number.format(row.runs)}</td>
                  <td>{number.format(row.inputTokens)}</td><td>{number.format(row.cachedInputTokens)}</td>
                  <td>{number.format(row.outputTokens)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </article>
  );
}

export function UsagePanel({ workers, usage, loading, error, onRefresh }: UsagePanelProps) {
  const items = usage?.items ?? [];
  const totalTokens = items.reduce((sum, { localStats }) => sum + localStats.totalInputTokens + localStats.totalOutputTokens, 0);
  const totalRuns = items.reduce((sum, { localStats }) => sum + localStats.totalRuns, 0);
  const queried = items.filter((item) => item.credits || item.windows.some((window) => window.remainingPercent !== null)).length;
  return (
    <main className="usage-panel" aria-labelledby="usage-heading">
      <div className="mission-inner">
        <header className="mission-header">
          <div><h1 id="usage-heading">模型用量与剩余配额</h1>
            {usage && <p>上次更新 <Timestamp value={usage.fetchedAt} /></p>}
          </div>
          <button className="btn" type="button" disabled={loading} onClick={() => onRefresh(true)}>
            {loading ? '正在刷新…' : '刷新剩余用量'}
          </button>
        </header>
        {error && <p className="mission-feedback" role="alert">读取用量失败 · {error}</p>}
        <dl className="mission-metrics">
          <div><dt>接入 CLI 引擎</dt><dd>{new Set(workers.map((worker) => worker.engine)).size}</dd></div>
          <div><dt>可查剩余额度</dt><dd className="metric-active">{usage ? queried : '—'}</dd></div>
          <div><dt>累计调用次数</dt><dd title={number.format(totalRuns)}>{usage ? compactNumber.format(totalRuns) : '—'}</dd></div>
          <div><dt>累计 Token</dt><dd title={number.format(totalTokens)}>{usage ? compactNumber.format(totalTokens) : '—'}</dd></div>
        </dl>
        <div className="usage-grid" aria-busy={loading}>
          {items.map((item) => <UsageCard key={item.engine} item={item} workers={workers} />)}
        </div>
        {loading && !usage && <p role="status">正在读取 CLI 用量…</p>}
        {usage && !items.length && <p role="status">暂无 CLI 用量记录。</p>}
      </div>
    </main>
  );
}
