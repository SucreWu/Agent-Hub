import { Fragment, memo } from 'react';

export interface RunLogEntry {
  id: number;
  taskId: string;
  subtaskId: string | null;
  workerId: string | null;
  level: string;
  message: string;
  createdAt: string;
}

export type LogScope = 'all' | 'task' | `subtask:${string}`;

export function logMatchesScope(log: RunLogEntry, scope: Exclude<LogScope, 'all'>): boolean {
  if (scope === 'task') return log.subtaskId === null;
  return log.subtaskId !== null && scope === `subtask:${log.subtaskId}`;
}

const LOG_LIMIT = 500;

export function mergeLogEntries(snapshot: RunLogEntry[], incoming: RunLogEntry[]): RunLogEntry[] {
  if (incoming.length === 1 && (snapshot.at(-1)?.id ?? 0) < incoming[0].id) {
    return [...snapshot.slice(1 - LOG_LIMIT), incoming[0]];
  }
  const byId = new Map<number, RunLogEntry>();
  for (const log of snapshot) byId.set(log.id, log);
  for (const log of incoming) byId.set(log.id, log);
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-LOG_LIMIT);
}

interface LogLine {
  title?: string;
  text?: string;
  output?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function formatTurn(usage: unknown): LogLine {
  const tokens = asRecord(usage);
  const counts = [
    ['输入', tokens?.input_tokens],
    ['缓存命中', tokens?.cached_input_tokens],
    ['输出', tokens?.output_tokens],
  ].flatMap(([name, count]) => typeof count === 'number' ? [`${name} ${count}`] : []);
  return { title: '回合完成', text: counts.length > 0 ? `${counts.join(' · ')}（Token）` : undefined };
}

function formatCommand(item: Record<string, unknown>, eventType: unknown): LogLine {
  const status = item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0)
    ? '命令失败'
    : eventType === 'item.completed' || item.status === 'completed'
      ? '命令完成'
      : '执行命令';
  const exit = typeof item.exit_code === 'number' ? `（退出码 ${item.exit_code}）` : '';
  return {
    title: `${status}${exit}`,
    text: typeof item.command === 'string' ? item.command : undefined,
    output: typeof item.aggregated_output === 'string' ? item.aggregated_output : undefined,
  };
}

function formatLine(line: string): LogLine {
  if (!line.trimStart().startsWith('{')) return { text: line };
  try {
    const event = asRecord(JSON.parse(line));
    const item = asRecord(event?.item) ?? event;
    switch (item?.type) {
      case 'agent_message':
        if (typeof item.text === 'string') return { title: '工人消息', text: item.text };
        break;
      case 'command_execution':
        return formatCommand(item, event?.type);
      case 'turn.completed':
        return formatTurn(item.usage);
    }
  } catch {
    // 保留不完整的 JSON 和普通日志，便于排查原始输出。
  }
  return { text: line };
}

const UNKNOWN_LOG_TIME = '时间未知';

function formatLogTime(createdAt: string): string | null {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return null;

  // 使用浏览器本地日期和时间，午夜按 00 点显示。
  const padTwo = (part: number) => String(part).padStart(2, '0');
  const year = String(date.getFullYear()).padStart(4, '0');
  const day = [date.getMonth() + 1, date.getDate()].map(padTwo).join('-');
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(padTwo).join(':');
  return `${year}-${day} ${time}`;
}

const LogRow = memo(function LogRow({ log }: { log: RunLogEntry }) {
  const time = formatLogTime(log.createdAt);
  return (
    <li className="run-log-row" data-level={log.level}>
      <div className="run-log-meta">
        {time === null ? <span>{UNKNOWN_LOG_TIME}</span> : <time dateTime={log.createdAt}>{time}</time>}
        <span className="run-log-level">{log.level}</span>
        <span>{log.subtaskId ?? '任务级'}</span>
        {log.workerId && <span>{log.workerId}</span>}
      </div>
      {log.message.split(/\r?\n/).map(formatLine).map((line, index) => (
        <div className="run-log-line" key={index}>
          {line.title && <strong>{line.title}</strong>}
          {line.text && <div className="run-log-text">{line.text}</div>}
          {line.output && <pre className="run-log-output">{line.output}</pre>}
        </div>
      ))}
    </li>
  );
});

function rawLogHeader(log: RunLogEntry): string {
  const time = formatLogTime(log.createdAt) ?? UNKNOWN_LOG_TIME;
  const source = log.subtaskId ?? '任务级';
  const worker = log.workerId ? ` · ${log.workerId}` : '';
  return `[${time} · ${log.level} · ${source}${worker}]`;
}

export function RunLogs({ logs, raw }: { logs: RunLogEntry[]; raw: boolean }) {
  if (logs.length === 0) return <div className="pre-box">暂无执行日志</div>;
  if (raw) {
    return (
      <pre className="pre-box run-log-raw">
        {logs.map((log, index) => (
          <Fragment key={log.id}>
            {index > 0 && '\n'}
            <span className="run-log-raw-header">{rawLogHeader(log)}</span>
            {'\n'}{log.message}
          </Fragment>
        ))}
      </pre>
    );
  }

  return (
    <ol className="run-log-list" aria-label="实时日志">
      {logs.map((log) => <LogRow key={log.id} log={log} />)}
    </ol>
  );
}
