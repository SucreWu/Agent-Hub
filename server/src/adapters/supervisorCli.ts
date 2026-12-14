import type { RunCliOptions } from './index.js';
import {
  asRecord, asText, buildHeadlessInvocation, frameTokenUsage, MissingCliCommandError, openCli, readContent,
  type CliOutputObserver, type JsonRecord, type TokenUsage,
} from './cliSupport.js';
import { startCodexSupervisor } from './codexSupervisor.js';

export interface SupervisorCliInput {
  prompt: string;
  imagePaths?: string[];
  readableDirs?: string[];
}

export interface SupervisorCliOptions extends Omit<RunCliOptions, 'onLog' | 'permissionOverride'> {
  onText: (event: SupervisorTextEvent) => void;
  rpcTimeoutMs?: number;
  purpose?: 'standalone-chat';
  onOutput?: CliOutputObserver;
  onTool?: (name: string, status: 'started' | 'completed') => void;
}

export interface SupervisorTextEvent {
  type: 'assistant_text';
  text: string;
}

export type SupervisorAppendMode = 'steer' | 'queue_only';

export interface ActiveSupervisorTurn {
  sessionId: string | null;
  turnId: string | null;
}

export type SupervisorAppendReceipt =
  | { status: 'accepted'; turnId: string }
  | { status: 'rejected' | 'unknown'; reason: string }
  | { status: 'queue_only' };

export interface SupervisorCliResult {
  exitCode: number;
  sessionId: string | null;
  finalMessage: string;
  error?: string;
  usage?: TokenUsage;
}

export interface SupervisorCliTurn {
  appendMode: SupervisorAppendMode;
  getActiveTurn(): ActiveSupervisorTurn | null;
  append(input: SupervisorCliInput): Promise<SupervisorAppendReceipt>;
  result: Promise<SupervisorCliResult>;
  dispose(): Promise<void>;
}

export function startSupervisorCli(opts: SupervisorCliOptions, launch = openCli): SupervisorCliTurn {
  try {
    if (opts.worker.engine === 'codex') return startCodexSupervisor(opts, launch);
    if (opts.worker.engine === 'kimi' || opts.worker.engine === 'agy') return startHeadless(opts, launch);
    return failedTurn('queue_only', '该工人不支持监工咨询。');
  } catch (cause) {
    const startupError = opts.purpose === 'standalone-chat' ? '无法启动聊天进程。' : '无法启动监工进程。';
    const error = cause instanceof MissingCliCommandError ? cause.message : startupError;
    return failedTurn(opts.worker.engine === 'codex' ? 'steer' : 'queue_only', error);
  }
}

function failedTurn(appendMode: SupervisorAppendMode, error: string): SupervisorCliTurn {
  return {
    appendMode,
    getActiveTurn: () => null,
    append: async () => ({ status: 'rejected', reason: error }),
    result: Promise.resolve({ exitCode: 1, sessionId: null, finalMessage: '', error }),
    dispose: async () => {},
  };
}

function startHeadless(opts: SupervisorCliOptions, launch: typeof openCli): SupervisorCliTurn {
  const invocation = buildHeadlessInvocation({ ...opts, permissionOverride: 'read-only' });
  const isKimi = opts.worker.engine === 'kimi';
  const standalone = opts.purpose === 'standalone-chat';
  const kimiTools = opts.onTool && new Map<string, string>();
  const agyTools = opts.onTool && new Map<number, 'started' | 'completed'>();
  let sessionId: string | null = null;
  let active = true;
  let disposed = false;
  let error: string | undefined;
  let finalMessage = '';
  let usage: TokenUsage | undefined;
  let agyResultSeen = false;
  let agyStream = '';
  let agyLastStep: number | undefined;
  let agyLastText = '';

  function publish(text: string) {
    if (text) opts.onText({ type: 'assistant_text', text });
  }

  function captureSession(id: string | undefined) {
    if (!active || !id?.trim()) return;
    const expectedId = opts.resumeSessionId || sessionId;
    if (expectedId && id !== expectedId) {
      error = 'CLI 返回的会话编号与请求不一致。';
      sessionId = null;
      active = false;
      void child.stop();
      return;
    }
    sessionId = id;
  }

  function onKimi(frame: JsonRecord) {
    if (frame.role === 'meta' && frame.type === 'session.resume_hint') {
      captureSession(asText(frame.session_id));
      return;
    }
    const toolCalls: unknown[] = Array.isArray(frame.tool_calls) ? frame.tool_calls : [];
    if (frame.role === 'assistant' && toolCalls.length && kimiTools) {
      for (const call of toolCalls) {
        const tool = asRecord(call);
        const id = asText(tool?.id);
        const name = asText(asRecord(tool?.function)?.name);
        if (!id || !name || kimiTools.has(id)) continue;
        kimiTools.set(id, name);
        opts.onTool?.(name, 'started');
      }
    } else if (frame.role === 'tool' && kimiTools) {
      const id = asText(frame.tool_call_id);
      const name = id && kimiTools.get(id);
      if (id && name) {
        kimiTools.delete(id);
        opts.onTool?.(name, 'completed');
      }
    } else if (frame.role === 'assistant' && !toolCalls.length) {
      const text = readContent(frame.content);
      if (text?.trim()) {
        finalMessage = text;
        publish(text);
      }
    }
  }

  function onAgy(frame: JsonRecord) {
    if (agyResultSeen) return;
    if (frame.event === 'init') {
      captureAgySession(frame, asRecord(frame.init));
    } else if (frame.event === 'step_update') {
      const step = asRecord(frame.step_update);
      if (step?.step_type === 'tool' && agyTools) {
        captureAgySession(frame, step);
        const index = step.step_index;
        const name = asText(step.tool_name) || asText(asRecord(step.tool_info)?.name);
        const status = step.state === 'ACTIVE' ? 'started' : step.state === 'DONE' ? 'completed' : undefined;
        if (active && typeof index === 'number' && name && status && agyTools.get(index) !== 'completed' && agyTools.get(index) !== status) {
          agyTools.set(index, status);
          opts.onTool?.(name, status);
        }
        return;
      }
      if (step?.step_type !== 'agent_response') return;
      captureAgySession(standalone ? frame : undefined, step);
      const delta = asText(step.text_delta);
      if (active && delta) {
        if (step.step_index !== agyLastStep) agyLastText = '';
        agyLastStep = typeof step.step_index === 'number' ? step.step_index : undefined;
        agyLastText += delta;
        agyStream += delta;
        publish(delta);
      }
    } else if (frame.event === 'result') {
      const result = asRecord(frame.result);
      captureAgySession(standalone ? frame : undefined, result);
      if (!active) return;
      if (standalone) usage = frameTokenUsage(frame, 'agy');
      agyResultSeen = true;
      active = false;
      if (result?.status !== 'SUCCESS') {
        error = standalone ? 'agy 聊天执行失败。' : 'agy 监工执行失败。';
        return;
      }
      finalMessage = asText(result.response) || agyLastText;
      // 汇总可能重复本轮所有增量，也可能只包含最后一个助手步骤。
      const streamed = finalMessage.startsWith(agyStream) ? agyStream : agyLastText;
      if (finalMessage.startsWith(streamed)) publish(finalMessage.slice(streamed.length));
    }
  }

  function captureAgySession(frame: JsonRecord | undefined, payload: JsonRecord | undefined) {
    const outerId = asText(frame?.conversation_id);
    const innerId = asText(payload?.conversation_id);
    captureSession(outerId || innerId);
    if (standalone && outerId && innerId) captureSession(innerId);
  }

  const child = launch(invocation, opts, (frame) => {
    if (!active) return;
    if (!standalone || (isKimi && frame.role === 'assistant')) {
      usage = frameTokenUsage(frame, opts.worker.engine) ?? usage;
    }
    if (isKimi) onKimi(frame);
    else onAgy(frame);
  }, undefined, opts.onOutput);
  child.stdin.end(invocation.stdin ?? '', 'utf8');

  const result = child.closed.then((code): SupervisorCliResult => {
    active = false;
    if (disposed) error ??= standalone ? '聊天已停止。' : '监工进程已清理。';
    else if (!child.started) error ??= standalone ? '无法启动聊天进程。' : '无法启动监工进程。';
    else if (code !== 0) error ??= standalone ? '聊天进程异常退出。' : '监工进程异常退出。';
    else if (!isKimi && !agyResultSeen) error ??= 'agy 未返回本轮结果。';
    if (opts.resumeSessionId && sessionId !== opts.resumeSessionId) {
      error ??= 'CLI 未确认已恢复指定会话。';
    }
    return {
      exitCode: code || (error ? 1 : 0),
      sessionId,
      finalMessage: finalMessage.trim(),
      ...(error && { error }),
      ...(usage && { usage }),
    };
  });
  return {
    appendMode: 'queue_only',
    getActiveTurn: () => active ? { sessionId, turnId: null } : null,
    // 由上层安排下一轮。这里没有写入 CLI 的操作。
    append: async () => active ? { status: 'queue_only' } : { status: 'rejected', reason: '监工轮次已结束。' },
    result,
    dispose: async () => {
      if (active || standalone) {
        active = false;
        disposed = true;
      }
      await child.stop();
    },
  };
}
