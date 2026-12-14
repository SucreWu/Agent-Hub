import { stripVTControlCharacters } from 'node:util';
import type { RunCliOptions } from './index.js';
import { openCli, type CliOutputObserver, type TokenUsage } from './cliSupport.js';
import {
  startSupervisorCli, type ActiveSupervisorTurn, type SupervisorAppendMode, type SupervisorAppendReceipt,
  type SupervisorCliInput,
} from './supervisorCli.js';

const TOOL_LABELS = {
  read: '读取文件',
  search: '搜索工作区',
  command: '运行命令',
  write: '处理文件变更',
  webSearch: '搜索网页',
  webFetch: '读取网页',
  imageView: '查看图片',
  mcp: '调用外部工具',
} as const;

type ChatTool = keyof typeof TOOL_LABELS;

const PUBLIC_TOOLS = {
  codex: new Map<string, ChatTool>([
    ['commandExecution', 'command'], ['fileChange', 'write'], ['mcpToolCall', 'mcp'],
    ['dynamicToolCall', 'mcp'], ['webSearch', 'webSearch'], ['imageView', 'imageView'],
  ]),
  kimi: new Map<string, ChatTool>([
    ['Read', 'read'], ['ReadFile', 'read'], ['Glob', 'search'], ['Grep', 'search'],
    ['Bash', 'command'], ['Shell', 'command'], ['Write', 'write'], ['Edit', 'write'],
    ['SearchWeb', 'webSearch'], ['FetchURL', 'webFetch'],
  ]),
  agy: new Map<string, ChatTool>([
    ['view_file', 'read'], ['list_dir', 'read'], ['find_by_name', 'search'], ['grep_search', 'search'],
    ['run_command', 'command'], ['write_to_file', 'write'], ['replace_file_content', 'write'],
    ['search_web', 'webSearch'], ['read_url_content', 'webFetch'],
  ]),
};

export type StandaloneChatCliEvent =
  | { type: 'assistantDelta'; text: string }
  | { type: 'progress'; tool: ChatTool; status: 'started' | 'completed'; message: string }
  | { type: 'diagnostic'; source: 'stdout' | 'stderr'; message: string };

export interface StandaloneChatCliOptions extends Omit<RunCliOptions, 'onLog' | 'permissionOverride'> {
  /** 由服务端确认 Kimi 可在本机信任此会话的工作目录。 */
  kimiLocalTrustConfirmed?: boolean;
  onEvent: (event: StandaloneChatCliEvent) => void;
}

export interface StandaloneChatCliResult {
  exitCode: number;
  nativeSessionId: string | null;
  finalText: string;
  error?: string;
  usage?: TokenUsage;
}

export interface StandaloneChatCliRun {
  appendMode: SupervisorAppendMode;
  getActiveTurn(): ActiveSupervisorTurn | null;
  append(input: SupervisorCliInput): Promise<SupervisorAppendReceipt>;
  result: Promise<StandaloneChatCliResult>;
  stop(): Promise<void>;
}

function diagnosticObserver(onEvent: StandaloneChatCliOptions['onEvent']): CliOutputObserver {
  const emitted = new Set<string>();
  return (source, raw) => {
    const line = stripVTControlCharacters(raw).trim();
    if (!line || /[{}]/.test(line) || line.startsWith('"')) return;
    if (line.startsWith('[') && !/^\[(?:warn(?:ing)?|error|fatal)\]/i.test(line)) return;

    // 公开诊断只发送固定文案，原始日志可能混有凭据、推理和路径。
    let message: string;
    if (/\b(?:unauthorized|authentication failed|invalid api key|login required)\b/i.test(line)) {
      message = 'CLI 身份验证失败。';
    } else if (/\b(?:permission denied|access is denied|eacces|eperm)\b/i.test(line)) {
      message = 'CLI 遇到权限错误。';
    } else if (/\b(?:timed?\s*out|etimedout|econnrefused|econnreset|tls|certificate)\b/i.test(line)) {
      message = 'CLI 遇到连接或超时错误。';
    } else if (/\bwarn(?:ing)?\b/i.test(line) || /^警告[：:]/.test(line)) {
      message = 'CLI 发出运行警告。';
    } else if (/\b(?:error|fatal)\b/i.test(line) || /^错误[：:]/.test(line)) {
      message = 'CLI 报告运行错误。';
    } else {
      return;
    }

    const key = `${source}:${message}`;
    if (emitted.has(key)) return;
    emitted.add(key);
    onEvent({ type: 'diagnostic', source, message });
  };
}

function rejected(error: string): StandaloneChatCliRun {
  return {
    appendMode: 'queue_only',
    getActiveTurn: () => null,
    append: async () => ({ status: 'rejected', reason: error }),
    result: Promise.resolve({ exitCode: 1, nativeSessionId: null, finalText: '', error }),
    stop: async () => {},
  };
}

export function startStandaloneChatCli(opts: StandaloneChatCliOptions, launch = openCli): StandaloneChatCliRun {
  const { worker, cwd, prompt, modelOverride, reasoningEffortOverride, resumeSessionId, imagePaths, readableDirs, onEvent } = opts;
  const { engine } = worker;
  if (engine !== 'codex' && engine !== 'kimi' && engine !== 'agy') return rejected('自定义 CLI 不支持独立聊天。');
  if (engine === 'kimi' && opts.kimiLocalTrustConfirmed !== true) return rejected('请先确认 Kimi 聊天目录的本机信任。');
  if (resumeSessionId != null && !/^[^-\s\p{Cc}][^\s\p{Cc}]*$/u.test(resumeSessionId)) {
    return rejected('聊天会话编号无效。');
  }

  let stopped: Promise<void> | undefined;
  const emit: StandaloneChatCliOptions['onEvent'] = (event) => { if (!stopped) onEvent(event); };
  const turn = startSupervisorCli({
    // 独立聊天由服务端提供结构化设置，避免附加参数改变工作目录、权限、协议或会话。
    worker: { ...worker, extraArgs: [] },
    cwd, prompt, modelOverride, reasoningEffortOverride, resumeSessionId, imagePaths, readableDirs,
    purpose: 'standalone-chat',
    onText: ({ text }) => emit({ type: 'assistantDelta', text }),
    onOutput: diagnosticObserver(emit),
    onTool: (name, status) => {
      const tool = PUBLIC_TOOLS[engine].get(name);
      if (tool) emit({ type: 'progress', tool, status, message: TOOL_LABELS[tool] });
    },
  }, launch);

  return {
    appendMode: turn.appendMode,
    getActiveTurn: () => turn.getActiveTurn(),
    append: (input) => turn.append(input),
    result: turn.result.then(({ exitCode, sessionId, finalMessage, error, usage }) => ({
      exitCode,
      nativeSessionId: sessionId,
      finalText: finalMessage,
      ...(error && { error }),
      ...(usage && { usage }),
    })),
    stop: () => stopped ??= turn.dispose(),
  };
}
