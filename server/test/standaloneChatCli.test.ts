import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { openCli } from '../src/adapters/cliSupport.js';
import {
  startStandaloneChatCli, type StandaloneChatCliEvent, type StandaloneChatCliOptions,
} from '../src/adapters/standaloneChatCli.js';
import type { WorkerProfile } from '../src/types.js';

const childSource = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const readline = require('node:readline');
const { ENGINE: engine, SCENE: scene, EXPECTED_CWD: cwd, IMAGE: image, GATE: gate } = process.env;
const args = process.argv.slice(2);
const resuming = scene !== 'new-session';
const ids = { threadId: 'native-session', turnId: 'active-turn' };
const send = (data) => process.stdout.write(JSON.stringify(data) + '\n');
const notify = (method, params) => send({ method, params });
const reply = (frame, result) => send({ id: frame.id, result });
const counts = { input_tokens: 12, cache_read_tokens: 5, output_tokens: 3 };
const waitForGate = (next) => {
  const timer = setInterval(() => {
    if (!fs.existsSync(gate)) return;
    clearInterval(timer);
    next();
  }, 10);
};

function diagnostics() {
  process.stdout.write('WARN: 本机诊断 ' + image + ' api_key=私有凭据\n');
  process.stdout.write('WARN: 本机诊断重复\n');
  process.stdout.write('{"unknown":"ERROR 私有协议帧"}\n');
  process.stderr.write(JSON.stringify({ message: 'ERROR 私有协议帧', path: image }) + '\n');
  process.stderr.write('推理：私有推理\n');
  process.stderr.write('ERROR ' + '私'.repeat(9000) + '\n');
  process.stderr.write('\x1b[31mERROR: TLS connection failed Authorization: Bearer 私有凭据\x1b[0m\n');
}

assert.equal(process.cwd().toLowerCase(), cwd.toLowerCase());
if (engine === 'codex') {
  assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
  const item = (id, text, phase = 'final_answer') => ({ type: 'agentMessage', id, text, phase });
  const tool = { id: 'read-image', type: 'imageView', path: image, output: '私有工具结果' };
  const delta = (text) => notify('item/agentMessage/delta', { ...ids, itemId: 'answer', delta: text });
  const complete = (entry) => notify('item/completed', { ...ids, item: entry });
  const turnComplete = () => notify('turn/completed', {
    threadId: ids.threadId, turn: { id: ids.turnId, status: 'completed', items: [item('answer', '首段尾段'), tool] },
  });
  const reader = readline.createInterface({ input: process.stdin });
  reader.on('line', (line) => {
    const frame = JSON.parse(line);
    const params = frame.params;
    switch (frame.method) {
      case 'initialize':
        reply(frame, {});
        break;
      case 'initialized':
        break;
      case 'thread/resume':
      case 'thread/start':
        assert.equal(frame.method, resuming ? 'thread/resume' : 'thread/start');
        assert.deepEqual(params, {
          cwd, sandbox: 'read-only', approvalPolicy: 'never', model: 'codex-override',
          ...(resuming ? { threadId: ids.threadId, excludeTurns: true } : {}),
        });
        reply(frame, {
          thread: { id: scene === 'mismatch' ? 'wrong-session' : ids.threadId, turns: [{ items: [item('history', '私有历史')] }] },
          model: 'codex-actual',
        });
        break;
      case 'turn/start':
        assert.equal(params.threadId, ids.threadId);
        assert.equal(params.cwd, cwd);
        assert.equal(params.model, 'codex-override');
        assert.equal(params.effort, 'high');
        assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
        assert.equal(params.approvalPolicy, 'never');
        assert.deepEqual(params.input, [
          { type: 'text', text: '聊天系统提示\n\n---\n\n聊天正文', text_elements: [] },
          { type: 'localImage', path: image },
        ]);
        notify('item/started', { ...ids, item: tool });
        notify('item/completed', { ...ids, turnId: 'other-turn', item: { ...tool, type: 'webSearch' } });
        notify('item/reasoning/textDelta', { ...ids, delta: '私有推理' });
        notify('item/commandExecution/outputDelta', { ...ids, delta: '私有工具结果' });
        notify('item/started', { ...ids, item: { type: 'userMessage', id: 'user', content: params.input } });
        complete(item('intro', '开场', 'commentary'));
        delta('首段');
        reply(frame, { turn: { id: ids.turnId, status: 'inProgress' } });
        diagnostics();
        waitForGate(() => {
          if (scene === 'crash') return process.exit(7);
          complete(tool);
          complete(item('answer', '首段尾段'));
          complete(item('answer', '首段尾段'));
          notify('thread/tokenUsage/updated', { ...ids, tokenUsage: { last: counts } });
          turnComplete();
          turnComplete();
          delta('迟到正文');
        });
        break;
      default:
        assert.fail('收到意外的 Codex 请求');
    }
  });
} else if (engine === 'kimi') {
  assert.equal(args[0], '-p');
  assert.match(args[1], /只读模式约束[\s\S]*聊天系统提示[\s\S]*聊天正文/);
  assert.deepEqual(args.slice(2), ['--output-format', 'stream-json', '-m', 'kimi-override', ...(resuming ? ['-S', ids.threadId] : [])]);
  assert.equal(process.env.KIMI_MODEL_THINKING_EFFORT, 'high');
  send({ role: 'meta', type: 'system.version', session_id: '伪造会话' });
  send({ role: 'assistant', content: '完整首条' });
  send({ role: 'assistant', content: '私有工具前缀', tool_calls: [
    { id: 'safe-tool', function: { name: 'ReadFile', arguments: JSON.stringify({ path: image }) } },
    { id: 'unknown-tool', function: { name: '私有工具名称' } },
  ] });
  send({ role: 'tool', tool_call_id: 'safe-tool', content: '私有工具结果' });
  send({ role: 'tool', tool_call_id: 'unknown-tool', content: '私有工具结果' });
  diagnostics();
  waitForGate(() => {
    send({ role: 'assistant', content: [{ type: 'think', think: '私有推理' }, { type: 'text', text: '完整末条' }], usage: counts });
    if (scene !== 'no-confirmation') {
      process.stdout.write(JSON.stringify({
        role: 'meta', type: 'session.resume_hint', session_id: scene === 'mismatch' ? 'wrong-session' : ids.threadId,
      }));
    }
  });
} else {
  assert.deepEqual(args, ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--mode', 'plan', '--model', 'agy-model-low', ...(resuming ? ['--conversation', ids.threadId] : [])]);
  const reader = readline.createInterface({ input: process.stdin });
  reader.once('line', (line) => {
    const input = JSON.parse(line);
    assert.equal(input.event, 'user');
    assert.match(input.message.content, /无头只读约束[\s\S]*聊天系统提示[\s\S]*聊天正文/);
    send({ event: 'init', conversation_id: ids.threadId, init: { cwd } });
    const step = (step_index, step_type, fields) => send({
      event: 'step_update', step_update: { conversation_id: ids.threadId, step_index, step_type, ...fields },
    });
    step(1, 'agent_response', { state: 'DONE', text_delta: '开场' });
    step(2, 'thinking', { state: 'DONE', text_delta: '私有推理' });
    step(3, 'tool', { state: 'ACTIVE', tool_name: 'view_file', tool_info: { parameters: { path: image } } });
    step(3, 'tool', { state: 'DONE', tool_name: 'view_file', tool_info: { output: '私有工具结果' } });
    step(3, 'tool', { state: 'DONE', tool_name: 'view_file' });
    step(4, 'tool', { state: 'DONE', tool_name: '私有工具名称' });
    step(5, 'agent_response', { state: 'ACTIVE', text_delta: '首段' });
    diagnostics();
    waitForGate(() => {
      step(5, 'agent_response', { state: 'DONE', text_delta: '尾段' });
      if (scene === 'missing-result') return;
      send({ event: 'result', result: {
        status: scene === 'failed-result' ? 'ERROR' : 'SUCCESS', error: '私有错误细节', usage: counts,
        response: scene === 'failed-result' ? '私有错误正文' : '首段尾段。',
        conversation_id: scene === 'mismatch' ? 'wrong-session' : ids.threadId,
      } });
      send({ event: 'result', result: { status: 'SUCCESS', response: '重复结果' } });
      step(5, 'agent_response', { state: 'DONE', text_delta: '迟到正文' });
    });
  });
}
`;

const nativeSessionId = 'native-session';
const usage = { inputTokens: 12, cachedInputTokens: 5, outputTokens: 3 };

function fixture(t: TestContext, engine: WorkerProfile['engine'], scene = 'success') {
  const cwd = mkdtempSync(path.join(tmpdir(), 'agent hub chat '));
  const script = path.join(cwd, 'cli.cjs');
  const image = path.join(cwd, '聊天图片 & 附件.png');
  const gate = path.join(cwd, '继续');
  writeFileSync(script, childSource, 'utf8');
  const worker: WorkerProfile = {
    id: 'worker', name: '聊天测试', engine, commandPath: '模拟入口',
    model: 'profile-model', reasoningEffort: 'medium', permission: 'workspace-write', maxConcurrency: 1,
    systemPrompt: '聊天系统提示', extraArgs: ['--mode', 'auto', '--output-format=text', '--continue', '--model', '旧参数'],
    envVars: { ENGINE: engine, SCENE: scene, EXPECTED_CWD: cwd, IMAGE: image, GATE: gate },
    fallbackChain: [], status: 'AVAILABLE', cooldownUntil: null, lastError: null, createdAt: '',
  };
  const opts: StandaloneChatCliOptions = {
    worker, cwd, prompt: '聊天正文', resumeSessionId: scene === 'new-session' ? undefined : nativeSessionId,
    modelOverride: engine === 'agy' ? 'agy-model-low' : `${engine}-override`, reasoningEffortOverride: 'high',
    imagePaths: engine === 'codex' ? [image] : undefined, kimiLocalTrustConfirmed: true,
    onEvent: () => {},
  };
  const events: StandaloneChatCliEvent[] = [];
  const live = Promise.withResolvers<void>();
  const run = startStandaloneChatCli({
    ...opts,
    onEvent: (event) => {
      events.push(event);
      if (event.type === 'assistantDelta') live.resolve();
    },
  }, (inv, options, onFrame, onLine, onOutput) => openCli({
    ...inv, command: process.execPath, args: [script, ...inv.args],
  }, options, onFrame, onLine, onOutput));
  t.after(async () => {
    await run.stop();
    rmSync(script);
    rmSync(gate, { force: true });
    rmdirSync(cwd);
  });
  return { run, events, live: live.promise, release: () => writeFileSync(gate, '', 'utf8'), image };
}

for (const [engine, finalText, texts, tools] of [
  ['codex', '首段尾段', ['开场', '首段', '尾段'], ['imageView:started', 'imageView:completed']],
  ['kimi', '完整末条', ['完整首条', '完整末条'], ['read:started', 'read:completed']],
  ['agy', '首段尾段。', ['开场', '首段', '尾段', '。'], ['read:started', 'read:completed']],
] as const) {
  test(`${engine} 使用有效参数，实时输出白名单事件并按协议收口`, { timeout: 8000 }, async (t) => {
    const { run, live, events, release, image } = fixture(t, engine);
    let settled = false;
    void run.result.then(() => { settled = true; });
    await live;
    assert.equal(settled, false);
    release();
    const result = await run.result;
    assert.deepEqual(result, {
      exitCode: 0, nativeSessionId, finalText, usage: engine === 'codex' ? { ...usage, model: 'codex-actual' } : usage,
    });
    assert.deepEqual(events.flatMap((event) => event.type === 'assistantDelta' ? [event.text] : []), texts);
    assert.deepEqual(events.flatMap((event) => event.type === 'progress' ? [`${event.tool}:${event.status}`] : []), tools);
    const diagnostics = events.filter((event) => event.type === 'diagnostic');
    assert.deepEqual(diagnostics.map(({ source, message }) => [source, message]).sort(), [
      ['stderr', 'CLI 遇到连接或超时错误。'], ['stdout', 'CLI 发出运行警告。'],
    ]);
    const visible = JSON.stringify({ events, result });
    assert.doesNotMatch(visible, /私有|迟到|重复结果|api_key|Authorization|Bearer/);
    assert.ok(!visible.includes(JSON.stringify(image).slice(1, -1)));
  });
}

for (const engine of ['codex', 'kimi', 'agy'] as const) {
  test(`${engine} 新建会话返回 CLI 确认的编号`, { timeout: 8000 }, async (t) => {
    const { run, live, release } = fixture(t, engine, 'new-session');
    await live;
    release();
    const result = await run.result;
    assert.equal(result.exitCode, 0);
    assert.equal(result.nativeSessionId, nativeSessionId);
  });

  test(`${engine} 返回不同会话编号时失败`, { timeout: 8000 }, async (t) => {
    const { run, live, release } = fixture(t, engine, 'mismatch');
    if (engine !== 'codex') {
      await live;
      release();
    }
    const result = await run.result;
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.nativeSessionId, null);
    assert.match(result.error ?? '', /不一致/);
    if (engine === 'agy') assert.equal(result.usage, undefined);
  });
}

test('Kimi 缺少有效会话提示时不确认续接', { timeout: 8000 }, async (t) => {
  const { run, live, release } = fixture(t, 'kimi', 'no-confirmation');
  await live;
  release();
  const result = await run.result;
  assert.equal(result.exitCode, 1);
  assert.equal(result.nativeSessionId, null);
  assert.match(result.error ?? '', /未确认/);
});

for (const [scene, error] of [['failed-result', /执行失败/], ['missing-result', /未返回本轮结果/]] as const) {
  test(`agy 返回公开错误 ${scene}`, { timeout: 8000 }, async (t) => {
    const { run, live, release } = fixture(t, 'agy', scene);
    await live;
    release();
    const result = await run.result;
    assert.equal(result.exitCode, 1);
    assert.match(result.error ?? '', error);
    assert.doesNotMatch(JSON.stringify(result), /私有|重复结果/);
  });
}

test('Codex 异常退出保留进程退出码和已接收的正文', { timeout: 8000 }, async (t) => {
  const { run, live, release, events } = fixture(t, 'codex', 'crash');
  await live;
  release();
  const result = await run.result;
  assert.equal(result.exitCode, 7);
  assert.equal(result.nativeSessionId, nativeSessionId);
  assert.equal(result.finalText, '首段');
  assert.match(result.error ?? '', /退出/);
  assert.doesNotMatch(JSON.stringify({ events, result }), /私有/);
});

for (const engine of ['codex', 'agy'] as const) {
  test(`${engine} 停止可重复调用并等到进程退出`, { timeout: 8000 }, async (t) => {
    const { run, live, events } = fixture(t, engine);
    await live;
    const eventCount = events.length;
    const stop = run.stop();
    assert.equal(run.stop(), stop);
    await stop;
    assert.equal(run.stop(), stop);
    const result = await run.result;
    assert.equal(result.exitCode, 1);
    assert.match(result.error ?? '', /已停止/);
    assert.equal(events.length, eventCount);
  });
}

test('未显式确认信任的 Kimi 和自定义 CLI 都在启动前返回公开错误', async () => {
  const worker = { engine: 'kimi' } as WorkerProfile;
  const opts = { worker, cwd: process.cwd(), prompt: '测试', onEvent: () => assert.fail('拒绝启动时没有输出') };
  const launch: typeof openCli = () => assert.fail('拒绝启动时没有子进程');
  const kimi = startStandaloneChatCli(opts, launch);
  const custom = startStandaloneChatCli({ ...opts, worker: { ...worker, engine: 'custom' } }, launch);
  assert.match((await kimi.result).error ?? '', /本机信任/);
  assert.match((await custom.result).error ?? '', /不支持独立聊天/);
  await kimi.stop();
  await custom.stop();
});
