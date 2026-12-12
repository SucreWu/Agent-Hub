import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import {
  runCliWorker, startSupervisorCli, type SupervisorCliOptions, type SupervisorCliTurn,
} from '../src/adapters/index.js';
import { openCli } from '../src/adapters/cliSupport.js';
import type { WorkerProfile } from '../src/types.js';

const cwd = process.cwd();
const initialImage = path.join(cwd, '初始 附件.png');
const followupImage = path.join(cwd, '追加 & 附件.png');
const threadId = 'thread-fixture';
const turnId = 'turn-fixture';

const childSource = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const readline = require('node:readline');
const scene = process.env.SCENE;
const args = process.argv.slice(2);
assert.equal(process.cwd().toLowerCase(), process.env.EXPECTED_CWD.toLowerCase());
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\r\n');
const reply = (request, result) => send({ id: request.id, result });
const notify = (method, params) => send({ method, params });
const ids = { threadId: 'thread-fixture', turnId: 'turn-fixture' };
const item = (id, text) => ({ type: 'agentMessage', id, text, phase: 'final_answer' });
const complete = (items = [], status = 'completed') => notify('turn/completed', {
  threadId: ids.threadId, turn: { id: ids.turnId, status, items },
});
const delta = (text) => notify('item/agentMessage/delta', { ...ids, itemId: 'answer', delta: text });

if (scene === 'legacy') {
  assert.deepEqual(args.slice(0, 4), ['exec', 'resume', '-c', 'sandbox_mode=workspace-write']);
  assert.deepEqual(args.slice(-3), ['--', 'legacy-session', '-']);
  let input = '';
  process.stdin.setEncoding('utf8').on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    assert.equal(input, '监工系统提示\n\n---\n\n只读测试正文');
    send({ type: 'thread.started', thread_id: 'legacy-session' });
    send({ type: 'item.completed', item: { type: 'agent_message', text: '旧事件正文' } });
    fs.writeFileSync(args[args.indexOf('-o') + 1], '旧结果文件');
  });
} else if (scene.startsWith('kimi')) {
  assert.deepEqual(args.slice(2), ['--output-format', 'stream-json', '-S', 'session-kimi']);
  assert.equal(args[0], '-p');
  assert.match(args[1], /只读模式约束/);
  process.stderr.write('私有 stderr 正文\n');
  send({ role: 'meta', type: 'system.version', version: '2.9.1' });
  send({ role: 'meta', type: '其他元信息', session_id: '伪造会话' });
  send({ role: 'assistant', content: '私有工具前缀', tool_calls: [{ type: 'function' }] });
  send({ role: 'tool', content: '私有工具结果' });
  send({ role: 'assistant', content: [{ type: 'think', think: '私有推理' }, { type: 'text', text: '完整消息' }] });
  if (scene !== 'kimi-no-hint') {
    const session_id = scene === 'kimi-mismatch' ? 'session-other' : 'session-kimi';
    process.stdout.write(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id }));
  }
} else if (scene.startsWith('agy')) {
  assert.deepEqual(args, ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--mode', 'plan', '--conversation', 'conversation-agy']);
  const reader = readline.createInterface({ input: process.stdin });
  const inputs = [];
  reader.on('line', (line) => inputs.push(JSON.parse(line)));
  reader.on('close', () => {
    assert.equal(inputs.length, 1);
    assert.match(inputs[0].message.content, /无头只读约束/);
    const conversation_id = 'conversation-agy';
    send({ event: 'init', conversation_id, init: { cwd: process.cwd() } });
    const step = (fields) => send({ event: 'step_update', step_update: { conversation_id, step_index: 2, ...fields } });
    step({ step_type: 'tool', text_delta: '私有工具结果' });
    step({ step_type: 'thinking', text_delta: '私有推理' });
    step({ step_type: 'agent_response', state: 'ACTIVE', text_delta: '可见' });
    step({ step_type: 'agent_response', state: 'DONE', text_delta: '增量\n' });
    process.stderr.write('私有 stderr 正文\n');
    if (scene === 'agy-error') {
      send({ event: 'result', result: { conversation_id, status: 'ERROR', error: '私有错误细节' } });
    } else {
      send({ event: 'result', result: { conversation_id, status: 'SUCCESS', response: '可见增量\n' } });
      send({ event: 'result', result: { conversation_id, status: 'SUCCESS', response: '重复结果' } });
    }
  });
} else {
  assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
  const reader = readline.createInterface({ input: process.stdin });
  let initialized = false;
  let requested = false;
  let steerCount = 0;
  reader.on('line', (line) => {
    const frame = JSON.parse(line);
    const params = frame.params;
    switch (frame.method) {
      case 'initialize':
        assert.equal(params.clientInfo.name, 'agent_hub');
        if (scene === 'startup-timeout') break;
        reply(frame, {});
        break;
      case 'initialized':
        initialized = true;
        break;
      case 'thread/start':
      case 'thread/resume':
        assert.ok(initialized);
        assert.equal(params.sandbox, 'read-only');
        assert.equal(params.approvalPolicy, 'never');
        assert.equal(params.cwd, process.env.EXPECTED_CWD);
        assert.equal(params.model, '测试模型');
        if (scene === 'resume') {
          assert.equal(frame.method, 'thread/resume');
          assert.equal(params.threadId, ids.threadId);
          assert.equal(params.excludeTurns, true);
        } else {
          assert.equal(frame.method, 'thread/start');
        }
        reply(frame, { thread: { id: ids.threadId, turns: [{ items: [item('history', '历史正文')] }] } });
        break;
      case 'turn/start': {
        assert.equal(params.threadId, ids.threadId);
        assert.equal(params.cwd, process.env.EXPECTED_CWD);
        assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
        assert.deepEqual(params.input, [
          { type: 'text', text: '监工系统提示\n\n---\n\n只读测试正文', text_elements: [] },
          { type: 'localImage', path: process.env.INITIAL_IMAGE },
        ]);
        requested = true;
        if (scene === 'resume') {
          // 一个 stdout 分片内同时到达的通知可能早于 RPC 回执。
          process.stdout.write([
            { method: 'item/completed', params: { ...ids, item: item('answer', '恢复成功') } },
            { method: 'turn/completed', params: { threadId: ids.threadId, turn: { id: ids.turnId, status: 'completed', items: [] } } },
            { id: frame.id, result: { turn: { id: ids.turnId, status: 'inProgress' } } },
          ].map((value) => JSON.stringify(value)).join('\n') + '\n');
          break;
        }
        reply(frame, { turn: { id: ids.turnId, status: 'inProgress' } });
        if (scene !== 'stream') {
          delta('活动');
          break;
        }
        notify('item/agentMessage/delta', { ...ids, turnId: 'other-turn', itemId: 'noise', delta: '其他轮次' });
        notify('item/agentMessage/delta', { ...ids, threadId: 'other-thread', itemId: 'noise', delta: '其他会话' });
        notify('item/reasoning/textDelta', { ...ids, delta: '私有推理' });
        notify('item/completed', { ...ids, item: { type: 'commandExecution', text: '私有工具结果' } });
        process.stdout.write('stdout 噪声\n{无效协议帧}\n');
        process.stderr.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { ...ids, itemId: 'noise', delta: '私有 stderr 正文' } }) + '\n');
        const bytes = Buffer.from(JSON.stringify({
          method: 'item/agentMessage/delta', params: { ...ids, itemId: 'answer', delta: '首段' },
        }) + '\r\n');
        const split = bytes.indexOf(Buffer.from('首')) + 1;
        process.stdout.write(bytes.subarray(0, split));
        setTimeout(() => process.stdout.write(bytes.subarray(split)), 20);
        break;
      }
      case 'turn/steer':
        assert.ok(requested);
        assert.equal(++steerCount, 1);
        assert.equal(params.threadId, ids.threadId);
        assert.equal(params.expectedTurnId, ids.turnId);
        assert.deepEqual(params.input, [
          { type: 'text', text: '请读取图片并追加回答', text_elements: [] },
          { type: 'localImage', path: process.env.FOLLOWUP_IMAGE },
        ]);
        if (scene === 'stream') {
          delta('追加');
          notify('item/completed', { ...ids, item: item('answer', '首段追加。') });
          notify('item/completed', { ...ids, item: item('answer', '首段追加。') });
          complete([item('answer', '首段追加。'), item('snapshot', '补充')]);
          complete();
          delta('迟到正文');
          setTimeout(() => reply(frame, { turnId: ids.turnId }), 100);
        } else if (scene === 'reject') {
          complete();
          setTimeout(() => send({ id: frame.id, error: { code: -32602, message: '私有拒绝细节' } }), 50);
        } else if (scene === 'wrong-ack') {
          reply(frame, { turnId: 'other-turn' });
          complete();
        } else if (scene === 'crash') {
          process.stderr.write('私有崩溃详情\n');
          process.exit(7);
        } else if (scene === 'timeout') {
          complete();
        }
        break;
      default:
        assert.fail('收到了预期之外的请求');
    }
  });
}
`;

function fixture(t: TestContext, scene: string, engine: WorkerProfile['engine'] = 'codex'): SupervisorCliOptions {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent hub & cli '));
  const script = path.join(dir, 'fake.cjs');
  const win = process.platform === 'win32';
  const wrapper = path.join(dir, win ? 'fake.cmd' : 'fake.sh');
  writeFileSync(script, childSource, 'utf8');
  writeFileSync(wrapper, win
    ? '@echo off\r\n"%FAKE_NODE%" "%~dp0fake.cjs" %*\r\n'
    : '#!/bin/sh\nexec "$FAKE_NODE" "$(dirname "$0")/fake.cjs" "$@"\n', { encoding: 'utf8', mode: 0o755 });
  t.after(() => {
    unlinkSync(script);
    unlinkSync(wrapper);
    rmdirSync(dir);
  });
  return {
    worker: {
      id: 'test', name: '监工测试', engine, commandPath: wrapper,
      model: engine === 'codex' ? '测试模型' : '', permission: 'workspace-write',
      maxConcurrency: 1, extraArgs: engine === 'kimi' ? ['--plan', '--auto'] : [],
      envVars: { FAKE_NODE: process.execPath, SCENE: scene, EXPECTED_CWD: dir, INITIAL_IMAGE: initialImage, FOLLOWUP_IMAGE: followupImage },
      systemPrompt: '监工系统提示', fallbackChain: [], status: 'AVAILABLE',
      cooldownUntil: null, lastError: null, createdAt: '',
    },
    cwd: dir, prompt: '只读测试正文', imagePaths: [initialImage], onText: () => {},
    rpcTimeoutMs: 1500,
  };
}

function launch(t: TestContext, opts: SupervisorCliOptions): SupervisorCliTurn {
  // Kimi 的实际入口是 exe，原生参数需要完整保留提示中的换行。
  const run = opts.worker.engine === 'kimi'
    ? startSupervisorCli(opts, (inv, options, onFrame) => openCli({
      command: process.execPath,
      args: [path.join(path.dirname(inv.command), 'fake.cjs'), ...inv.args],
    }, options, onFrame))
    : startSupervisorCli(opts);
  t.after(() => run.dispose());
  return run;
}

const followup = { prompt: '请读取图片并追加回答', imagePaths: [followupImage] };

test('Windows 包装脚本保留参数和标准输入，正文先流出，收口去重并等待追加回执', { timeout: 5000 }, async (t) => {
  const texts: string[] = [];
  const opts = fixture(t, 'stream');
  const first = Promise.withResolvers<void>();
  const terminal = Promise.withResolvers<void>();
  opts.onText = ({ text }) => {
    texts.push(text);
    if (text === '首段') first.resolve();
    if (text === '补充') terminal.resolve();
  };
  const run = launch(t, opts);
  let finished = false;
  void run.result.then(() => { finished = true; });
  assert.equal(run.appendMode, 'steer');
  assert.equal((await run.append(followup)).status, 'rejected');
  await first.promise;
  assert.equal(finished, false);
  assert.deepEqual(run.getActiveTurn(), { sessionId: threadId, turnId });
  const receipt = run.append(followup);
  await terminal.promise;
  assert.equal(run.getActiveTurn(), null);
  assert.equal(finished, false);
  assert.equal((await run.append(followup)).status, 'rejected');
  assert.deepEqual(await receipt, { status: 'accepted', turnId });
  assert.deepEqual(await run.result, { exitCode: 0, sessionId: threadId, finalMessage: '补充' });
  assert.deepEqual(texts, ['首段', '追加', '。', '补充']);
});

test('恢复真实返回的会话编号并处理先于启动回执的本轮通知', { timeout: 5000 }, async (t) => {
  const texts: string[] = [];
  const opts = fixture(t, 'resume');
  const run = launch(t, { ...opts, resumeSessionId: threadId, onText: ({ text }) => texts.push(text) });
  assert.deepEqual(await run.result, { exitCode: 0, sessionId: threadId, finalMessage: '恢复成功' });
  assert.deepEqual(texts, ['恢复成功']);
});

for (const [scene, status, exitCode] of [
  ['reject', 'rejected', 0],
  ['wrong-ack', 'unknown', 0],
  ['timeout', 'unknown', 0],
  ['crash', 'unknown', 7],
] as const) {
  test('区分追加回执和轮次结果 ' + scene, { timeout: 5000 }, async (t) => {
    const ready = Promise.withResolvers<void>();
    const opts = fixture(t, scene);
    const run = launch(t, { ...opts, rpcTimeoutMs: 600, onText: () => ready.resolve() });
    await ready.promise;
    const receipt = await run.append(followup);
    assert.equal(receipt.status, status);
    assert.doesNotMatch(JSON.stringify(receipt), /私有/);
    const result = await run.result;
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.finalMessage, '活动');
    assert.doesNotMatch(JSON.stringify(result), /私有/);
    assert.equal(run.getActiveTurn(), null);
  });
}

test('初始化超时不会留下活动轮次或子进程', { timeout: 5000 }, async (t) => {
  const run = launch(t, { ...fixture(t, 'startup-timeout'), rpcTimeoutMs: 400 });
  assert.equal((await run.result).exitCode, 1);
  assert.match((await run.result).error ?? '', /超时/);
  assert.equal(run.getActiveTurn(), null);
});

test('进程无法启动时返回中文错误并允许重复清理', { timeout: 5000 }, async (t) => {
  const opts = fixture(t, 'unused');
  opts.worker.commandPath = path.join(tmpdir(), 'agent-hub-no-such-command.exe');
  const run = launch(t, opts);
  const result = await run.result;
  assert.equal(result.exitCode, 1);
  assert.equal(result.finalMessage, '');
  assert.match(result.error ?? '', /Codex 进程/);
  await run.dispose();
  await run.dispose();
  assert.equal((await run.append(followup)).status, 'rejected');
});

test('主动清理将未收到回执的追加标为送达未知', { timeout: 5000 }, async (t) => {
  const ready = Promise.withResolvers<void>();
  const run = launch(t, { ...fixture(t, 'dispose'), onText: () => ready.resolve() });
  await ready.promise;
  const receipt = run.append(followup);
  await delay(30);
  await run.dispose();
  assert.equal((await receipt).status, 'unknown');
  assert.match((await run.result).error ?? '', /已清理/);
});

for (const scene of ['kimi', 'kimi-no-hint', 'kimi-mismatch'] as const) {
  test('Kimi 仅显示完整助手消息，依据会话提示验证恢复 ' + scene, { timeout: 5000 }, async (t) => {
    const texts: string[] = [];
    const opts = fixture(t, scene, 'kimi');
    const run = launch(t, { ...opts, resumeSessionId: 'session-kimi', onText: ({ text }) => texts.push(text) });
    assert.equal(run.appendMode, 'queue_only');
    assert.deepEqual(await run.append(followup), { status: 'queue_only' });
    const result = await run.result;
    assert.equal(result.exitCode, scene === 'kimi' ? 0 : 1);
    assert.equal(result.sessionId, scene === 'kimi' ? 'session-kimi' : null);
    assert.equal(result.finalMessage, '完整消息');
    assert.deepEqual(texts, ['完整消息']);
  });
}

for (const scene of ['agy', 'agy-error'] as const) {
  test('agy 仅显示助手增量并过滤终态错误和重复结果 ' + scene, { timeout: 5000 }, async (t) => {
    const texts: string[] = [];
    const opts = fixture(t, scene, 'agy');
    const run = launch(t, { ...opts, resumeSessionId: 'conversation-agy', onText: ({ text }) => texts.push(text) });
    assert.equal(run.appendMode, 'queue_only');
    assert.deepEqual(await run.append(followup), { status: 'queue_only' });
    const result = await run.result;
    assert.equal(result.exitCode, scene === 'agy' ? 0 : 1);
    assert.equal(result.sessionId, 'conversation-agy');
    assert.equal(result.finalMessage, scene === 'agy' ? '可见增量' : '');
    assert.doesNotMatch(JSON.stringify(result), /私有/);
    assert.deepEqual(texts, ['可见', '增量\n']);
  });
}

test('执行工人的原有续聊参数、日志和最终结果契约仍可使用', { timeout: 5000 }, async (t) => {
  const opts = fixture(t, 'legacy');
  const logs: string[] = [];
  const result = await runCliWorker({
    ...opts, imagePaths: [], resumeSessionId: 'legacy-session', onLog: (_level, line) => logs.push(line),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.sessionId, 'legacy-session');
  assert.equal(result.finalMessage, '旧结果文件');
  assert.match(result.combinedOutput, /旧事件正文/);
  assert.equal(logs.length, 2);
});
