import { CodexRpc } from './codexRpc.js';
import { asRecord, asText, cliCommand, effectiveRunConfig, parseTokenUsage, withSystemPrompt, type openCli, type JsonRecord } from './cliSupport.js';
import type {
  SupervisorAppendReceipt, SupervisorCliInput, SupervisorCliOptions, SupervisorCliResult, SupervisorCliTurn,
} from './supervisorCli.js';

function codexInput(input: SupervisorCliInput) {
  return [
    { type: 'text', text: input.prompt, text_elements: [] },
    ...(input.imagePaths ?? []).map((path) => ({ type: 'localImage', path })),
  ];
}

interface AgentMessage {
  text: string;
  completed: boolean;
  phase?: string;
}

const OBSERVED_TOOL_ITEMS = new Set(['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'fileChange']);

export function startCodexSupervisor(opts: SupervisorCliOptions, launch: typeof openCli): SupervisorCliTurn {
  const command = cliCommand(opts.worker);
  const child = launch({ command, args: ['app-server', '--listen', 'stdio://'] }, opts, onFrame, undefined, opts.onOutput);
  const rpc = new CodexRpc(child.stdin, opts.rpcTimeoutMs ?? 30_000);
  const messages = new Map<string, AgentMessage>();
  const tools = opts.onTool && new Map<string, 'started' | 'completed'>();
  const steers = new Set<Promise<SupervisorAppendReceipt>>();
  const standalone = opts.purpose === 'standalone-chat';
  let earlyFrames: Array<[string, JsonRecord]> | undefined;
  let threadId: string | null = null;
  let turnId: string | null = null;
  let ending = false;
  let usage: SupervisorCliResult['usage'];
  let previousTotal: SupervisorCliResult['usage'];
  let model: string | undefined;
  let resolveResult!: (result: SupervisorCliResult) => void;
  const result = new Promise<SupervisorCliResult>((resolve) => { resolveResult = resolve; });

  function finish(error?: string, exitCode = error ? 1 : 0) {
    if (ending) return;
    ending = true;
    earlyFrames = undefined;
    // 完成通知关闭追加入口，已发送的请求仍可等到回执。
    void Promise.all(steers).then(async () => {
      rpc.disconnect();
      await child.stop();
      const replies = [...messages.values()].filter((item) => item.text.trim());
      const final = replies.findLast((item) => item.phase === 'final_answer')
        ?? replies.findLast((item) => item.phase !== 'commentary')
        ?? replies.at(-1);
      resolveResult({ exitCode, sessionId: threadId, finalMessage: final?.text.trim() ?? '', ...(usage && { usage: { ...usage, model } }), ...(error && { error }) });
    });
  }

  function publish(text: string) {
    if (text) opts.onText({ type: 'assistant_text', text });
  }

  function completeItem(item: JsonRecord | undefined) {
    const id = asText(item?.id);
    const text = asText(item?.text);
    if (item?.type !== 'agentMessage' || !id || text === undefined) return;
    const previous = messages.get(id);
    messages.set(id, { text, completed: true, phase: asText(item.phase) ?? previous?.phase });
    if (!previous?.completed && text.startsWith(previous?.text ?? '')) {
      publish(text.slice(previous?.text.length ?? 0));
    }
  }

  function observeToolItem(item: JsonRecord | undefined, status: 'started' | 'completed') {
    const id = asText(item?.id);
    const type = asText(item?.type);
    if (!tools || !id || !type || !OBSERVED_TOOL_ITEMS.has(type)) return;
    const previous = tools.get(id);
    if (previous === status || previous === 'completed') return;
    tools.set(id, status);
    opts.onTool?.(type, status);
  }

  function onTurnFrame(method: string, params: JsonRecord) {
    if (ending) return;
    if (method === 'turn/completed') {
      const turn = asRecord(params.turn);
      if (turn?.id !== turnId) return;
      usage = parseTokenUsage(turn.usage ?? params.usage) ?? usage;
      // 先封闭追加入口，再发布完成快照里可能缺失的正文。
      const errorInfo = asRecord(turn.error)?.codexErrorInfo;
      const error = errorInfo === 'usageLimitExceeded' ? 'Codex 额度耗尽。'
        : standalone && errorInfo === 'unauthorized' ? 'Codex 身份验证失败。' : 'Codex 本轮未成功完成。';
      finish(turn.status === 'completed' ? undefined : error);
      if (Array.isArray(turn?.items)) {
        for (const raw of turn.items) {
          const item = asRecord(raw);
          completeItem(item);
          observeToolItem(item, 'completed');
        }
      }
      return;
    }
    if (params.turnId !== turnId) return;
    if (method === 'thread/tokenUsage/updated') {
      const snapshot = asRecord(params.tokenUsage);
      const total = parseTokenUsage(snapshot?.total);
      const last = parseTokenUsage(snapshot?.last);
      if (total && previousTotal && usage) {
        usage = {
          inputTokens: usage.inputTokens + Math.max(0, total.inputTokens - previousTotal.inputTokens),
          cachedInputTokens: usage.cachedInputTokens + Math.max(0, total.cachedInputTokens - previousTotal.cachedInputTokens),
          outputTokens: usage.outputTokens + Math.max(0, total.outputTokens - previousTotal.outputTokens),
        };
      } else {
        usage = last ?? usage;
      }
      previousTotal = total;
    } else if (method === 'item/agentMessage/delta') {
      const id = asText(params.itemId);
      const delta = asText(params.delta);
      if (!id || !delta) return;
      const previous = messages.get(id);
      if (previous?.completed) return;
      messages.set(id, { text: (previous?.text ?? '') + delta, completed: false, phase: previous?.phase });
      publish(delta);
    } else if (method === 'item/completed') {
      const item = asRecord(params.item);
      completeItem(item);
      observeToolItem(item, 'completed');
    } else {
      const item = asRecord(params.item);
      const id = asText(item?.id);
      if (item?.type === 'agentMessage' && id && !messages.has(id)) {
        messages.set(id, { text: '', completed: false, phase: asText(item.phase) });
      }
      observeToolItem(item, 'started');
    }
  }

  function onFrame(frame: JsonRecord) {
    if (rpc.receive(frame)) return;
    const method = asText(frame.method);
    if (!method || ending) return;
    if (typeof frame.id === 'string' || typeof frame.id === 'number') {
      // 诊断轮次不接受服务端反向的审批或输入请求。
      rpc.send({ id: frame.id, error: { code: -32601, message: standalone ? '聊天不处理此请求。' : '监工不处理此请求。' } });
      return;
    }
    const params = asRecord(frame.params);
    if (!params || !threadId || params.threadId !== threadId) return;
    const itemType = asText(asRecord(params.item)?.type);
    const publicItem = (method === 'item/started' || method === 'item/completed')
      && (itemType === 'agentMessage' || (tools && itemType && OBSERVED_TOOL_ITEMS.has(itemType)));
    if (!publicItem && method !== 'item/agentMessage/delta' && method !== 'turn/completed' && method !== 'thread/tokenUsage/updated') return;
    if (earlyFrames) earlyFrames.push([method, params]);
    else if (turnId) onTurnFrame(method, params);
  }

  async function start() {
    const initialized = await rpc.call('initialize', {
      clientInfo: { name: 'agent_hub', title: 'Agent Hub', version: '0.1.0' },
    });
    if (ending) return;
    if (initialized.status !== 'ok') return finish(initialized.reason);
    if (!rpc.send({ method: 'initialized' })) return finish('无法完成 Codex 初始化。');

    const { cwd, resumeSessionId, worker } = opts;
    const config = effectiveRunConfig(opts);
    const threadParams = { cwd, sandbox: 'read-only', approvalPolicy: 'never', ...(config.model && { model: config.model }) };
    const thread = await (resumeSessionId
      ? rpc.call('thread/resume', { ...threadParams, threadId: resumeSessionId, excludeTurns: true })
      : rpc.call('thread/start', threadParams));
    if (ending) return;
    if (thread.status !== 'ok') return finish(thread.reason);
    const id = asText(asRecord(asRecord(thread.result)?.thread)?.id);
    if (!id?.trim()) return finish('Codex 未确认本轮会话编号。');
    if (resumeSessionId && id !== resumeSessionId) {
      return finish(standalone ? 'Codex 返回的会话编号与请求不一致。' : 'Codex 未确认本轮会话编号。');
    }
    threadId = id;
    model = asText(asRecord(thread.result)?.model) || config.model || undefined;

    earlyFrames = [];
    const started = await rpc.call('turn/start', {
      threadId,
      input: codexInput({ prompt: withSystemPrompt(worker, opts.prompt), imagePaths: opts.imagePaths }),
      cwd,
      ...(config.model && { model: config.model }),
      ...(config.reasoningEffort && { effort: config.reasoningEffort }),
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      approvalPolicy: 'never',
    });
    if (ending) return;
    if (started.status !== 'ok') return finish(started.reason);
    turnId = asText(asRecord(asRecord(started.result)?.turn)?.id) || null;
    if (!turnId) return finish('Codex 未返回活动轮次编号。');
    const buffered = earlyFrames;
    earlyFrames = undefined;
    for (const [method, params] of buffered) onTurnFrame(method, params);
  }

  async function sendSteer(activeThreadId: string, activeTurnId: string, input: SupervisorCliInput): Promise<SupervisorAppendReceipt> {
    const reply = await rpc.call('turn/steer', {
      threadId: activeThreadId,
      expectedTurnId: activeTurnId,
      input: codexInput(input),
    });
    if (reply.status !== 'ok') return reply;
    if (asText(asRecord(reply.result)?.turnId) !== activeTurnId) {
      return { status: 'unknown', reason: 'Codex 回执的轮次编号与请求不一致。' };
    }
    return { status: 'accepted', turnId: activeTurnId };
  }

  void child.closed.then((code) => {
    rpc.disconnect();
    finish(child.started ? 'Codex 进程在本轮完成前退出。' : '无法启动 Codex 进程。', code || 1);
  });
  if (child.started) void start().catch(() => finish('Codex 轮次启动异常。'));

  return {
    appendMode: 'steer',
    getActiveTurn: () => !ending && threadId && turnId ? { sessionId: threadId, turnId } : null,
    append: (input) => {
      if (ending || !threadId || !turnId) {
        return Promise.resolve({ status: 'rejected', reason: '当前没有可追加的 Codex 轮次。' });
      }
      const receipt = sendSteer(threadId, turnId, input);
      steers.add(receipt);
      void receipt.then(() => steers.delete(receipt));
      return receipt;
    },
    result,
    dispose: async () => {
      rpc.disconnect();
      finish(standalone ? '聊天已停止。' : '监工进程已清理。');
      await result;
    },
  };
}
