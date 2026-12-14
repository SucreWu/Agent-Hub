import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  asRecord, asText, buildHeadlessInvocation, cliCommand, effectiveRunConfig, frameTokenUsage, modelExtraArgs,
  readContent, readJsonLine, spawnCli, terminateChildProcess, withSystemPrompt,
  type CliInvocation, type JsonRecord, type TokenUsage,
} from './cliSupport.js';
import type { PermissionMode, ReasoningEffort, WorkerProfile } from '../types.js';

export interface RunCliOptions {
  worker: WorkerProfile;
  cwd: string;
  prompt: string;
  modelOverride?: string;
  reasoningEffortOverride?: ReasoningEffort;
  imagePaths?: string[];
  readableDirs?: string[];
  permissionOverride?: PermissionMode;
  resumeSessionId?: string | null;
  signal?: AbortSignal;
  onLog: (level: 'stdout' | 'stderr', line: string) => void;
}

export interface RunCliResult {
  exitCode: number;
  sessionId: string | null;
  finalMessage: string;
  combinedOutput: string;
  usage?: TokenUsage;
  aborted?: boolean;
}

export function buildInvocation(opts: RunCliOptions, lastMsgFile: string): CliInvocation {
  const { worker, cwd, permissionOverride, resumeSessionId } = opts;

  if (worker.engine === 'codex') {
    const permission = permissionOverride || worker.permission;
    const fullPrompt = withSystemPrompt(worker, opts.prompt);
    const bin = cliCommand(worker);
    const { model, reasoningEffort } = effectiveRunConfig(opts);
    const modelArgs = [
      ...(model ? ['-m', model] : []),
      ...(reasoningEffort ? ['-c', `model_reasoning_effort=${reasoningEffort}`] : []),
    ];
    const imageArgs = (opts.imagePaths ?? []).flatMap((imagePath) => ['-i', imagePath]);
    if (resumeSessionId) {
      return {
        command: bin,
        args: [
          'exec', 'resume', '-c', `sandbox_mode=${permission}`, '--json', '-o', lastMsgFile,
          '--skip-git-repo-check', ...modelArgs, ...imageArgs, '--', resumeSessionId, '-',
        ],
        stdin: fullPrompt,
      };
    }
    const args = ['exec', '-C', cwd, '-s', permission, '--json', '-o', lastMsgFile, '--skip-git-repo-check'];
    args.push(...modelArgs, ...imageArgs, ...modelExtraArgs(worker, model, reasoningEffort), '-');
    return { command: bin, args, stdin: fullPrompt };
  }

  return buildHeadlessInvocation(opts);
}

interface CliEvent {
  sessionId?: string;
  text?: string;
  textDelta?: string;
  failed?: boolean;
}

function readAgyEvent(obj: JsonRecord): CliEvent {
  if (obj.event === 'step_update') {
    const step = asRecord(obj.step_update);
    if (step?.step_type === 'agent_response') {
      return {
        sessionId: asText(step.conversation_id) || asText(step.conversationId),
        textDelta: asText(step.text_delta),
      };
    }
    return {};
  }

  const result = asRecord(obj.result) ?? obj;
  const sessionId = asText(result.conversation_id) || asText(result.conversationId)
    || asText(obj.conversation_id) || asText(obj.conversationId);
  if (obj.event === 'init') {
    const init = asRecord(obj.init);
    return { sessionId: asText(init?.conversation_id) || asText(init?.conversationId) || sessionId };
  }
  if (obj.event !== 'result' && typeof result.status !== 'string') return {};

  const text = asText(result.response)?.trim() || asText(obj.result);
  const denied = Array.isArray(result.denied_actions) && result.denied_actions.length > 0;
  if (result.status === 'ERROR') {
    return { sessionId, failed: true, text: asText(result.error) || asText(asRecord(result.error)?.message) || text };
  }
  if (!text && denied) {
    return { sessionId, failed: true, text: 'agy 无头模式因工具权限被拒未生成正文，请检查权限模式或重试。' };
  }
  return { sessionId, text };
}

function readCliEvent(engine: WorkerProfile['engine'], obj: JsonRecord): CliEvent {
  if (engine === 'agy') return readAgyEvent(obj);

  const item = asRecord(obj.item);
  if (engine === 'codex') {
    if (obj.type === 'thread.started') return { sessionId: asText(obj.thread_id) };
    if (obj.type === 'item.completed' && item?.type === 'agent_message') return { text: asText(item.text) };
    if (obj.type === 'turn.failed') return { failed: true, text: asText(asRecord(obj.error)?.message) };
    return {};
  }

  if (engine === 'kimi') {
    const sessionId = asText(obj.session_id) || asText(obj.sessionId);
    const toolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
    const text = obj.role === 'assistant' && !toolCalls ? readContent(obj.content) : undefined;
    return { sessionId, text };
  }

  const sessionId = asText(obj.thread_id) || asText(obj.session_id) || asText(obj.conversation_id);
  const text = obj.type === 'item.completed'
    ? asText(item?.text)
    : asText(obj.result) ?? (obj.role === 'meta' ? undefined : asText(obj.content));
  if (obj.event === 'result') return readAgyEvent(obj);
  return { sessionId, text };
}

export function runCliWorker(opts: RunCliOptions, launch = spawnCli): Promise<RunCliResult> {
  const { signal } = opts;
  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: 130, sessionId: opts.resumeSessionId || null, finalMessage: '', combinedOutput: '', aborted: true,
    });
  }

  const lastMsgFile = path.join(os.tmpdir(), `agent-hub-last-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  const inv = buildInvocation(opts, lastMsgFile);
  const removeLastMessage = () => {
    try {
      fs.rmSync(lastMsgFile, { force: true });
    } catch (err) {
      opts.onLog('stderr', `清理工人正文临时文件失败：${String(err)}`);
    }
  };

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      child = launch === spawnCli ? spawnCli(inv, opts, true) : launch(inv, opts);
    } catch (error) {
      removeLastMessage();
      throw error;
    }

    let sessionId: string | null = opts.resumeSessionId || null;
    let combinedOutput = '';
    let usage: TokenUsage | undefined;
    let lastExtractedText = '';
    let streamedText = '';
    let plainStdout = '';
    let failed = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let aborted = false;
    let settled = false;
    const onAbort = () => {
      aborted = true;
      terminateChildProcess(child, true);
    };

    const handleLines = (buf: string, level: 'stdout' | 'stderr'): string => {
      const parts = buf.split(/\r?\n/);
      const remainder = parts.pop() ?? '';
      for (const line of parts) {
        if (!line.trim()) {
          continue;
        }
        combinedOutput += `${line}\n`;
        if (level === 'stdout' || opts.worker.engine === 'custom') {
          const obj = readJsonLine(line);
          if (obj) {
            usage = frameTokenUsage(obj, opts.worker.engine) ?? usage;
            const parsed = readCliEvent(opts.worker.engine, obj);
            if (parsed.sessionId) sessionId = parsed.sessionId;
            if (parsed.text?.trim()) lastExtractedText = parsed.text;
            if (parsed.textDelta) streamedText += parsed.textDelta;
            if (parsed.failed) failed = true;
          } else if (level === 'stdout') {
            plainStdout += `${line}\n`;
          }
        }
        opts.onLog(level, line);
      }
      return remainder;
    };

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdoutBuf = handleLines(stdoutBuf + chunk, 'stdout');
    });

    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderrBuf = handleLines(stderrBuf + chunk, 'stderr');
    });
    child.stdin.on('error', (err) => {
      opts.onLog('stderr', `写入工人输入失败：${err.message}`);
    });

    const finish = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);

      let fileMessage = '';
      try {
        handleLines(stdoutBuf + '\n', 'stdout');
        handleLines(stderrBuf + '\n', 'stderr');
        try {
          fileMessage = fs.readFileSync(lastMsgFile, 'utf8').trim();
        } catch {
          // 保留已从输出流提取的正文。
        }
      } finally {
        removeLastMessage();
      }

      const exitCode = aborted ? 130 : code === 0 && failed ? 1 : code ?? 1;
      const finalMessage = fileMessage || lastExtractedText || streamedText.trim() || plainStdout.trim();
      const launchError = aborted ? undefined : error?.message;
      resolve({
        exitCode,
        sessionId,
        finalMessage: launchError ?? (finalMessage || (exitCode !== 0 || opts.worker.engine === 'custom' ? combinedOutput.slice(-2000) : '')),
        combinedOutput: launchError === undefined ? combinedOutput : `${combinedOutput}\n${launchError}`,
        ...(usage && { usage }),
        ...(aborted && { aborted: true }),
      });
    };

    child.on('close', (code) => finish(code));
    child.on('error', (err) => {
      if (settled) return;
      opts.onLog('stderr', `启动工人进程失败：${err.message}`);
      finish(1, err);
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    // 自定义启动器可能在返回子进程前同步触发中止。
    if (signal?.aborted) {
      onAbort();
    } else if (inv.stdin !== null) {
      child.stdin.end(inv.stdin, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

export { startSupervisorCli } from './supervisorCli.js';
export type {
  ActiveSupervisorTurn,
  SupervisorAppendMode,
  SupervisorAppendReceipt,
  SupervisorCliInput,
  SupervisorCliOptions,
  SupervisorCliResult,
  SupervisorCliTurn,
  SupervisorTextEvent,
} from './supervisorCli.js';
