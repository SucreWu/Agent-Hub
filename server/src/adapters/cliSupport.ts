import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import type { RunCliOptions } from './index.js';
import { resolveRuntimeDir } from '../runtimePaths.js';
import { isCliModel, isReasoningEffort, type ReasoningEffort, type WorkerProfile } from '../types.js';

export interface CliInvocation {
  command: string;
  args: string[];
  stdin: string | null;
  env?: Record<string, string>;
}

export class MissingCliCommandError extends Error {}

export function cliCommand(worker: WorkerProfile): string {
  if (worker.engine === 'agy') return worker.commandPath || 'agy';
  if (worker.engine === 'custom') return worker.commandPath;
  const command = worker.commandPath?.trim();
  if (command) return command;
  const name = worker.engine === 'codex' ? 'Codex' : 'Kimi';
  throw new MissingCliCommandError(`${name} CLI 命令路径不能为空。`);
}

// 固定档位已由模型标识决定，Orchestrator 则在模型内部管理各角色的强度。
export function agyFixedEffort(model: string): ReasoningEffort | undefined {
  if (/\borchestrator\b/i.test(model)) return '';
  const suffix = /(?:[-:]|\s*\()(none|low|medium|high|xhigh|max)\)?$/i.exec(model)?.[1].toLowerCase();
  return suffix === 'none' ? '' : isReasoningEffort(suffix) ? suffix : undefined;
}

export function resolveEffectiveModelConfig(
  worker: WorkerProfile,
  override?: { model?: string; reasoningEffort?: ReasoningEffort },
): { model: string; reasoningEffort: ReasoningEffort } {
  const reasoningEffort = override?.reasoningEffort || worker.reasoningEffort || '';
  if (!isReasoningEffort(reasoningEffort)) throw new Error('推理强度无效。');
  const selected = override?.model;
  if (selected !== undefined && !isCliModel(selected)) throw new Error('模型必须是无控制字符的单行文本');
  const value = selected?.trim() || worker.model;
  if (!isCliModel(value)) throw new Error('模型必须是无控制字符的单行文本');
  const model = value.trim();
  return { model, reasoningEffort: worker.engine === 'agy' ? agyFixedEffort(model) ?? reasoningEffort : reasoningEffort };
}

export function effectiveRunConfig(opts: Pick<RunCliOptions, 'worker' | 'modelOverride' | 'reasoningEffortOverride'>) {
  return resolveEffectiveModelConfig(opts.worker, { model: opts.modelOverride, reasoningEffort: opts.reasoningEffortOverride });
}

// 设置页升级前的实例可能把模型选择写在附加参数中；仅移除已被本次结构化配置取代的选项。
export function modelExtraArgs(worker: WorkerProfile, model: string, effort: ReasoningEffort): string[] {
  const result: string[] = [];
  const suppressEffort = !!effort || (worker.engine === 'agy' && agyFixedEffort(model) !== undefined);
  for (let i = 0; i < worker.extraArgs.length; i++) {
    const arg = worker.extraArgs[i];
    const equals = arg.indexOf('=');
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const value = equals < 0 ? worker.extraArgs[i + 1] : arg.slice(equals + 1);
    const modelFlag = flag === '--model' || (worker.engine === 'agy' ? flag === '-model' : flag === '-m');
    const effortFlag = worker.engine !== 'codex' && (flag === '--effort' || (worker.engine === 'agy' && flag === '-effort'));
    const configFlag = worker.engine === 'codex' && (flag === '-c' || flag === '--config');
    const configKey = configFlag ? value?.split('=', 1)[0].trim() : undefined;
    if ((model && (modelFlag || configKey === 'model')) ||
        (suppressEffort && (effortFlag || configKey === 'model_reasoning_effort'))) {
      if (equals < 0 && value !== undefined && !value.startsWith('-')) i++;
      continue;
    }
    if (worker.engine !== 'agy' && model && /^-m[^-]/.test(arg)) continue;
    if (worker.engine === 'codex' && ((model && /^-cmodel\s*=/.test(arg)) ||
        (suppressEffort && /^-cmodel_reasoning_effort\s*=/.test(arg)))) continue;
    if (worker.engine === 'kimi' && suppressEffort && (arg === '--thinking' || arg === '--no-thinking')) continue;
    result.push(arg);
  }
  return result;
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  model?: string;
}

export function parseTokenUsage(raw: unknown): TokenUsage | undefined {
  const record = asRecord(raw);
  if (!record) return;
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const input = count(record.input_tokens ?? record.inputTokens ?? record.prompt_tokens);
  const output = count(record.output_tokens ?? record.outputTokens ?? record.completion_tokens);
  const cached = count(record.cached_input_tokens ?? record.cachedInputTokens ?? record.cache_read_tokens
    ?? record.cache_read_input_tokens ?? asRecord(record.prompt_tokens_details)?.cached_tokens);
  if (input === undefined && output === undefined && cached === undefined) return;
  return { inputTokens: input ?? 0, outputTokens: output ?? 0, cachedInputTokens: cached ?? 0 };
}

export function frameTokenUsage(frame: JsonRecord, engine: WorkerProfile['engine']): TokenUsage | undefined {
  if (engine === 'codex' && frame.type !== 'turn.completed') return;
  const result = asRecord(frame.result);
  const usage = parseTokenUsage(frame.usage ?? result?.usage);
  const model = asText(frame.model ?? result?.model);
  return usage && { ...usage, ...(model && { model }) };
}

export function withSystemPrompt(worker: WorkerProfile, prompt: string): string {
  return worker.systemPrompt ? `${worker.systemPrompt}\n\n---\n\n${prompt}` : prompt;
}

function extraAgyDirs(cwd: string, readableDirs?: string[]): string[] {
  const base = path.resolve(cwd);
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const raw of readableDirs ?? []) {
    if (!raw?.trim()) continue;
    const resolved = path.resolve(raw);
    const rel = path.relative(base, resolved);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) continue;
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(resolved);
  }
  return dirs;
}

export function buildHeadlessInvocation(opts: Omit<RunCliOptions, 'onLog'>): CliInvocation {
  const { worker, permissionOverride, resumeSessionId } = opts;
  const { model, reasoningEffort } = effectiveRunConfig(opts);
  const permission = permissionOverride || worker.permission;
  const fullPrompt = withSystemPrompt(worker, opts.prompt);
  const command = cliCommand(worker);

  if (worker.engine === 'kimi') {
    const kimiPrompt =
      permission === 'read-only'
        ? `【只读模式约束】禁止修改任何文件，请仅阅读分析并直接输出完整回复。\n\n${fullPrompt}`
        : fullPrompt;
    // kimi -p 非交互模式不允许与 --plan / --auto 同时使用。
    const args: string[] = ['-p', kimiPrompt, '--output-format', 'stream-json'];
    if (model) {
      args.push('-m', model);
    }
    if (resumeSessionId) {
      args.push('-S', resumeSessionId);
    }
    const safeExtraArgs = modelExtraArgs(worker, model, reasoningEffort).filter((arg) => arg !== '--plan' && arg !== '--auto');
    if (safeExtraArgs.length > 0) {
      args.push(...safeExtraArgs);
    }
    // Kimi 无头模式通过子进程环境设置强度，并发实例之间相互隔离。
    const env = reasoningEffort ? { KIMI_MODEL_THINKING_EFFORT: reasoningEffort } : undefined;
    return { command, args, stdin: null, env };
  }

  if (worker.engine === 'agy') {
    const agyPrompt =
      permission === 'read-only'
        ? `【无头只读约束】严禁调用 run_command / Bash 执行任何终端命令（无头模式会自动拒绝导致中断）。请仅使用文件读取/目录查看/搜索工具阅读代码，然后直接输出完整回复。\n\n${fullPrompt}`
        : fullPrompt;
    const args: string[] = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--mode',
      permission === 'read-only' ? 'plan' : 'auto',
    ];
    if (model) args.push('--model', model);
    // 带固定强度后缀的模型已经绑定档位，再传 --effort 会产生冲突。
    if (reasoningEffort && agyFixedEffort(model) === undefined) args.push('--effort', reasoningEffort);
    if (resumeSessionId) {
      args.push('--conversation', resumeSessionId);
    }
    for (const dir of extraAgyDirs(opts.cwd, opts.readableDirs)) {
      args.push('--add-dir', dir);
    }
    args.push(...modelExtraArgs(worker, model, reasoningEffort));
    const stdin = JSON.stringify({ event: 'user', message: { content: agyPrompt } }) + '\n';
    return { command, args, stdin };
  }

  // 自定义 CLI 通过标准输入接收提示词。
  return {
    command,
    args: [...worker.extraArgs],
    stdin: fullPrompt,
    env: {
      ...(model && { AGENT_HUB_MODEL: model }),
      ...(reasoningEffort && { AGENT_HUB_REASONING_EFFORT: reasoningEffort }),
    },
  };
}

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined;
}

export function readJsonLine(line: string): JsonRecord | undefined {
  if (!line.trimStart().startsWith('{')) return;
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export function asText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function readContent(value: unknown): string | undefined {
  if (!Array.isArray(value)) return asText(value);
  return value.map((part: unknown) => {
    const block = asRecord(part);
    return block?.type === 'text' ? asText(block.text) : undefined;
  }).join('');
}

function escapeCmdMeta(value: string): string {
  return value.replace(/([()\][%!^"\x60<>&|;, *?])/g, '^$1');
}

function buildCmdArgs(command: string, args: string[]): string[] {
  const escapedArgs = args.map((arg) => {
    const quoted = '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
    // cmd.exe 调用脚本和脚本转发参数各解析一次。
    return escapeCmdMeta(escapeCmdMeta(quoted));
  });
  return ['/d', '/s', '/v:off', '/c', '"' + [escapeCmdMeta(command), ...escapedArgs].join(' ') + '"'];
}

export function spawnCli(inv: Pick<CliInvocation, 'command' | 'args' | 'env'>, opts: Pick<RunCliOptions, 'cwd' | 'worker'>, processGroup = false) {
  const isCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(inv.command);
  const spawnCmd = isCmd ? process.env.ComSpec || 'cmd.exe' : inv.command;
  const spawnArgs = isCmd ? buildCmdArgs(inv.command, inv.args) : inv.args;

  return spawn(spawnCmd, spawnArgs, {
    cwd: opts.cwd,
    windowsHide: true,
    windowsVerbatimArguments: isCmd,
    detached: processGroup && process.platform !== 'win32',
    env: { ...process.env, ...opts.worker.envVars, ...inv.env, AGENT_HUB_DATA_DIR: resolveRuntimeDir('data') },
  });
}

/** 终止子进程树，非立即终止时先关闭输入并等待进程自行退出。 */
export function terminateChildProcess(child: ChildProcess, immediate = false): void {
  const pid = child.pid;
  if (!pid) return;

  const terminate = () => {
    if (process.platform === 'win32') {
      // Windows 包装脚本下面还有 Node 和原生 CLI，按本轮的进程树清理。
      const cleanup = spawn('taskkill.exe', ['/pid', String(pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      cleanup.once('error', () => child.kill());
      cleanup.once('exit', (code) => {
        if (code !== 0) child.kill();
      });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  };

  if (immediate) {
    terminate();
    return;
  }

  const timer = setTimeout(() => {
    child.removeListener('close', clearStopTimer);
    if (child.exitCode === null && child.signalCode === null) terminate();
  }, 500);
  const clearStopTimer = () => clearTimeout(timer);
  child.once('close', clearStopTimer);
  child.stdin?.end();
}

export type CliOutputObserver = (source: 'stdout' | 'stderr', line: string) => void;

const MAX_OBSERVED_LINE = 4096;

function observeStderr(input: Readable, onOutput: CliOutputObserver) {
  let line = '';
  let overflow = false;
  input.setEncoding('utf8').on('data', (chunk: string) => {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf('\n', offset);
      const end = newline < 0 ? chunk.length : newline;
      if (!overflow) {
        overflow = line.length + end - offset > MAX_OBSERVED_LINE;
        line = overflow ? '' : line + chunk.slice(offset, end);
      }
      if (newline < 0) break;
      if (line) onOutput('stderr', line);
      line = '';
      overflow = false;
      offset = newline + 1;
    }
  });
  input.once('end', () => { if (line) onOutput('stderr', line); });
}

export function openCli(
  inv: Pick<CliInvocation, 'command' | 'args' | 'env'>,
  opts: Pick<RunCliOptions, 'cwd' | 'worker'>,
  onFrame: (frame: JsonRecord) => void,
  onLine?: (line: string) => void,
  onOutput?: CliOutputObserver,
) {
  const child = spawnCli(inv, opts, true);
  let exited = false;
  let failed = false;
  let stopping = false;
  const closed = new Promise<number>((resolve) => {
    child.once('error', () => { failed = true; });
    child.once('exit', () => { exited = true; });
    child.once('close', (code) => {
      exited = true;
      resolve(failed ? 1 : code ?? 1);
    });
  });
  child.stdin.on('error', () => { failed = true; });
  child.stderr.on('error', () => { failed = true; });
  if (onOutput) observeStderr(child.stderr, onOutput);
  else child.stderr.resume();
  createInterface({ input: child.stdout, crlfDelay: Infinity })
    .on('error', () => { failed = true; })
    .on('line', (line) => {
      onLine?.(line);
      const frame = readJsonLine(line);
      if (frame) onFrame(frame);
      else if (line.length <= MAX_OBSERVED_LINE) onOutput?.('stdout', line);
    });

  return {
    started: child.pid !== undefined,
    stdin: child.stdin,
    closed,
    stop(immediately = false) {
      if (!stopping && !exited && child.pid) {
        stopping = true;
        terminateChildProcess(child, immediately);
        if (immediately) child.stdin.end();
      }
      return closed;
    },
  };
}
