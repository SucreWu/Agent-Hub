import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import type { StandaloneChatServiceOptions } from '../src/standaloneChat/service.js';
import type { Attachment, Page, SendTurnInput, Session, Turn, TurnEvent } from '../src/standaloneChat/contracts.js';
import type { EngineType } from '../src/types.js';

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hub-standalone-chat-')));
const previousData = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = root;

const { db, store } = await import('../src/db.js');
const { registerApplication } = await import('../src/application.js');
const { openCli } = await import('../src/adapters/cliSupport.js');
const { startStandaloneChatCli } = await import('../src/adapters/standaloneChatCli.js');
const { getCliUsage, resetCliUsageForTest } = await import('../src/adapters/usageTracker.js');
const { standaloneChatStore } = await import('../src/standaloneChat/store.js');
const { requestWorkerSlot } = await import('../src/workerSlots.js');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aI2sAAAAASUVORK5CYII=', 'base64');
const script = path.join(root, '模拟聊天.cjs');
const codexWorker = '独立 Codex';
const kimiWorker = '独立 Kimi';
const agyWorker = '独立 Agy';
const customWorker = '自定义工人';
const sessions = '/api/chatSessions';

const fakeCli = String.raw`
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { join } = require('node:path');
const { FAKE_CHAT_ENGINE: engine, AGENT_HUB_DATA_DIR: data } = process.env;
const args = process.argv.slice(2);
const turnId = randomUUID();
const usage = { input_tokens: 17, cache_read_tokens: 4, output_tokens: 9 };
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const labelOf = (text) => text.match(/用例=([a-z0-9-]+)/)?.[1] ?? 'attachment-only';
const trace = (label, extra) => appendFileSync(join(data, '聊天记录.jsonl'), JSON.stringify({
  label, engine, args, cwd: process.cwd(), ...extra,
}) + '\n');
const input = createInterface({ input: process.stdin });
let threadId;
let thread;
const notify = (method, params) => send({ method, params: { threadId, ...params } });
function finishWhenReady(label, finish) {
  if (!label.startsWith('hold-')) return finish();
  const timer = setInterval(() => {
    if (!existsSync(join(data, label + '.gate'))) return;
    clearInterval(timer);
    finish();
  }, 10);
  if (label === 'hold-tree') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true });
    writeFileSync(join(data, '子进程编号'), String(child.pid));
  }
}
if (engine === 'codex') {
  input.on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: {} });
    if (method === 'thread/start' || method === 'thread/resume') {
      thread = { method, params };
      threadId = params.threadId || randomUUID();
      if (params.model === '拒绝恢复') {
        trace('resume-rejected', { thread });
        send({ id, error: { code: -1, message: '私有错误原文' } });
        return;
      }
      send({ id, result: { thread: { id: threadId }, model: 'CLI 实际模型' } });
    }
    if (method !== 'turn/start') return;
    const label = labelOf(params.input[0].text);
    trace(label, { thread, params, threadId });
    send({ id, result: { turn: { id: turnId } } });
    const delta = (text) => notify('item/agentMessage/delta', { turnId, itemId: '回答', delta: text });
    delta('首段');
    notify('item/started', { turnId, item: { id: '工具', type: 'fileChange', output: '私有工具内容' } });
    if (label === 'failure') return setTimeout(() => process.exit(7), 30);
    finishWhenReady(label, () => {
      if (label === 'hold-replay') for (let count = 0; count < 120; count++) delta('续');
      delta('尾段');
      notify('thread/tokenUsage/updated', { turnId, tokenUsage: { last: usage } });
      const turn = { id: turnId, status: 'completed', items: [{ id: '回答', type: 'agentMessage', phase: 'final_answer',
        text: '首段' + (label === 'hold-replay' ? '续'.repeat(120) : '') + '尾段' }] };
      notify('turn/completed', { turn });
      notify('turn/completed', { turn });
      delta('迟到增量');
    });
  });
} else if (engine === 'kimi') {
  trace(labelOf(args[1]), { effort: process.env.KIMI_MODEL_THINKING_EFFORT });
  send({ role: 'assistant', content: 'Kimi 回复', usage });
  const resume = args.indexOf('-S');
  send({ role: 'meta', type: 'session.resume_hint', session_id: resume < 0 ? randomUUID() : args[resume + 1] });
} else if (engine === 'agy') {
  input.once('line', (line) => {
    const frame = JSON.parse(line);
    trace(labelOf(frame.message.content), { frame });
    send({ event: 'result', result: { status: 'SUCCESS', response: 'Agy 回复', usage, conversation_id: randomUUID() } });
  });
}
`;

function putWorker(id: string, engine: EngineType) {
  return store.upsertWorker({
    id, engine, name: id, commandPath: process.execPath, model: '工人默认模型', reasoningEffort: 'medium',
    permission: 'workspace-write', maxConcurrency: 1, extraArgs: ['--auto', '--model=旧参数'],
    envVars: { FAKE_CHAT_ENGINE: engine }, systemPrompt: '聊天系统提示',
  });
}

function startFakeCli(...[opts]: Parameters<typeof startStandaloneChatCli>) {
  return startStandaloneChatCli(opts, (invocation, cliOpts, onFrame, onLine, onOutput) => {
    assert.equal(invocation.command, process.execPath);
    return openCli({ ...invocation, args: [script, ...invocation.args] }, cliOpts, onFrame, onLine, onOutput);
  });
}

async function startApp(options: StandaloneChatServiceOptions = {}) {
  const app = Fastify({ logger: false });
  await registerApplication(app, { port: 0, standaloneChat: { startCli: startFakeCli, ...options } });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, origin };
}

let server: Awaited<ReturnType<typeof startApp>>;

before(async () => {
  await writeFile(script, fakeCli, 'utf8');
  for (const worker of store.listWorkers()) store.upsertWorker({ ...worker, commandPath: process.execPath });
  putWorker(codexWorker, 'codex');
  putWorker(kimiWorker, 'kimi');
  putWorker(agyWorker, 'agy');
  putWorker(customWorker, 'custom');
  server = await startApp();
});

after(async () => {
  await server?.app.close();
  db.close();
  if (previousData === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = previousData;
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function request(url: string, init: RequestInit = {}, origin = server.origin) {
  return fetch(origin + url, { signal: AbortSignal.timeout(12_000), ...init });
}

function post(url: string, body: object, origin?: string) {
  return request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, origin);
}

async function json<T>(response: Response, status: number): Promise<T> {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body as T;
}

function sessionUrl(session: Session): string {
  return `${sessions}/${session.id}`;
}

function turnUrl(turn: Turn): string {
  return `${sessions}/${turn.sessionId}/turns/${turn.id}`;
}

function newSession(workerId = codexWorker, origin?: string) {
  return post(sessions, { workerId }, origin).then((response) => json<Session>(response, 201));
}

function input(label: string, extra: Partial<SendTurnInput> = {}): SendTurnInput {
  return { requestId: label, message: '用例=' + label, attachmentIds: [], ...extra };
}

function send(session: Session, body: SendTurnInput, origin?: string) {
  return post(`${sessionUrl(session)}/turns`, body, origin).then((response) => json<Turn>(response, 202));
}

async function snapshot(url: string, origin?: string) {
  return json<{ session: Session; turns: Page<Turn> }>(await request(url, {}, origin), 200);
}

function decodeEvent(frame: string): TurnEvent | undefined {
  if (frame.startsWith(':')) return;
  const pair = /^id: (\d+)\ndata: (.+)$/.exec(frame);
  assert.ok(pair, frame);
  const entry: TurnEvent = JSON.parse(pair[2]);
  assert.equal(entry.seq, Number(pair[1]));
  return entry;
}

async function events(turn: Turn, suffix = '', headers?: HeadersInit, origin?: string) {
  const response = await request(`${turnUrl(turn)}/events${suffix}`, { headers }, origin);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream; charset=utf-8$/);
  assert.equal(response.headers.get('cache-control'), 'no-store, no-transform');
  const text = await response.text();
  assert.ok(text.startsWith(': 心跳\n\n'));
  return text.trimEnd().split('\n\n').flatMap((frame) => decodeEvent(frame) ?? []);
}

function assertDone(entries: TurnEvent[], status: Turn['status']) {
  assert.equal(entries.filter((event) => event.kind === 'done').length, 1);
  const last = entries.at(-1);
  assert.ok(last?.kind === 'done');
  assert.equal(last.data.status, status);
  return last.data;
}

async function until<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + 10_000;
  do {
    const value = await check();
    if (value) return value;
    await delay(15);
  } while (Date.now() < deadline);
  throw new Error('等待聊天测试条件超时');
}

async function trace(label: string) {
  const records = await readFile(path.join(root, '聊天记录.jsonl'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return records.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((item) => item.label === label);
}

test('所有独立聊天端点拒绝跨站、异源与非本机 Host，同源可访问，列表游标稳定', async () => {
  const session = await newSession();
  const another = await newSession();
  const targets = [
    ['GET', sessions], ['POST', sessions], ['GET', sessionUrl(session)], ['POST', `${sessionUrl(session)}/turns`],
    ['GET', `${sessionUrl(session)}/turns/轮次/events`], ['POST', `${sessionUrl(session)}/turns/轮次/stop`],
    ['POST', `${sessionUrl(session)}/attachments`], ['GET', `${sessionUrl(session)}/attachments/附件`],
    ['DELETE', `${sessionUrl(session)}/attachments/附件`], ['GET', `${sessionUrl(session)}/attachments/附件/preview`],
    ['OPTIONS', sessions], ['OPTIONS', `${sessionUrl(session)}/turns`],
  ];
  for (const [method, url] of targets) {
    const denied = await server.app.inject({
      method, url, headers: { host: new URL(server.origin).host, 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(denied.statusCode, 403, `${method} ${url}`);
    const crossOrigin = await server.app.inject({ method, url, headers: { host: 'localhost', origin: 'https://其他站点.example' } });
    assert.equal(crossOrigin.statusCode, 403, `${method} ${url}`);
    assert.equal(crossOrigin.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await server.app.inject({ url: sessions, headers: { host: '非本机.example' } })).statusCode, 403);
  const first = await json<Page<Session>>(await request(`${sessions}?limit=1`, { headers: {
    Origin: server.origin, 'Sec-Fetch-Site': 'same-origin',
  } }), 200);
  assert.deepEqual(first, { items: [another], nextCursor: another.id });
  await newSession();
  const older = await json<Page<Session>>(await request(`${sessions}?limit=1&before=${first.nextCursor}`), 200);
  assert.deepEqual(older, { items: [session], nextCursor: null });
  assert.equal((await request(`${sessions}?before=无效`)).status, 400);
  assert.equal((await request(`${sessions}?limit=1&limit=2`)).status, 400);
  assert.equal((await post(sessions, { workerId: customWorker })).status, 400);
  assert.equal((await post(sessions, { workerId: '未知工人' })).status, 404);
});

test('共享工人名额按顺序交接，排队停止不启动 CLI，运行停止回收进程树', { timeout: 18_000 }, async (t) => {
  const sessionA = await newSession();
  const sessionB = await newSession();
  const sessionC = await newSession();
  const taskSlot = requestWorkerSlot(codexWorker, () => store.getWorker(codexWorker)?.maxConcurrency);
  const releaseTask = await taskSlot.ready;
  t.after(releaseTask);
  const first = await send(sessionA, input('hold-tree'));
  const cancelled = await send(sessionB, input('queued-cancelled'));
  const last = await send(sessionC, input('after-cancel'));
  assert.equal(first.status, 'queued');
  assert.equal((await snapshot(sessionUrl(sessionC))).turns.items[0].status, 'queued');
  assert.equal(await trace('hold-tree'), undefined);
  const second = await send(sessionA, input('第二轮'));
  assert.equal(second.status, 'queued');
  assert.equal(second.startedAt, null);
  await json<Turn>(await post(`${turnUrl(second)}/stop`, {}), 200);
  assertDone(await events(second), 'cancelled');
  const queuedStop = await json<Turn>(await post(`${turnUrl(cancelled)}/stop`, {}), 200);
  assert.equal(queuedStop.startedAt, null);
  assertDone(await events(cancelled), 'cancelled');
  assert.equal(await trace('queued-cancelled'), undefined);

  releaseTask();
  await until(() => trace('hold-tree'));
  const pidFile = path.join(root, '子进程编号');
  await until(() => existsSync(pidFile));
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.equal(await trace('after-cancel'), undefined);
  const stopped = await Promise.all([1, 2].map(async () => json<Turn>(await post(`${turnUrl(first)}/stop`, {}), 200)));
  assert.deepEqual(stopped.map(({ status }) => status), ['cancelled', 'cancelled']);
  assertDone(await events(first), 'cancelled');
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      return true;
    }
  });
  assertDone(await events(last), 'completed');
  assert.equal(await trace('queued-cancelled'), undefined);
});

test('断线期间的正文通过游标补齐，边补边订阅且终态与用量各写一次', { timeout: 20_000 }, async () => {
  const session = await newSession();
  const body = input('hold-replay');
  const turn = await send(session, body);
  assert.equal((await send(session, body)).id, turn.id);
  const conflict = await post(`${sessionUrl(session)}/turns`, { ...body, message: '同编号不同正文' });
  assert.equal(conflict.status, 409);

  const worker = store.getWorker(codexWorker)!;
  let probes = 0;
  resetCliUsageForTest(async () => {
    probes++;
    return { windows: [], planType: null, credits: null };
  });
  const usage = () => getCliUsage([worker], store.getLocalUsageStatsByEngine());
  const beforeUsage = (await usage()).items[0].localStats;
  await usage();
  assert.equal(probes, 1);
  try {
    const response = await request(`${turnUrl(turn)}/events`);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const live: TurnEvent[] = [];
    let pending = '';
    try {
      while (!live.some((entry) => entry.kind === 'assistantDelta')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        const frames = (pending + decoder.decode(chunk.value, { stream: true })).split('\n\n');
        pending = frames.pop()!;
        for (const frame of frames) {
          const entry = decodeEvent(frame);
          if (entry) live.push(entry);
        }
      }
    } finally {
      await reader.cancel();
    }
    const lastSeq = live.at(-1)!.seq;
    const resumed = events(turn, '?after=1', { 'Last-Event-ID': String(lastSeq) });
    await writeFile(path.join(root, 'hold-replay.gate'), '', 'utf8');
    const backfill = await resumed;
    assertDone(backfill, 'completed');
    const full = await events(turn);
    assert.deepEqual(backfill, full.filter(({ seq }) => seq > lastSeq));
    assert.deepEqual(full.map((event) => event.seq), full.map((_, index) => index + 1));
    assert.equal(full.filter(({ kind }) => kind === 'assistantDelta').length, 122);
    assert.doesNotMatch(JSON.stringify(full), /迟到增量|私有工具内容/);
    assert.deepEqual(await events(turn, `?after=${lastSeq}`, { 'Last-Event-ID': '1' }), backfill);
    assert.deepEqual(await events(turn, `?after=${full.at(-1)!.seq}`), []);
    assert.equal((await request(`${turnUrl(turn)}/events?after=-1`)).status, 400);
    assert.equal((await request(`${turnUrl(turn)}/events`, { headers: { 'Last-Event-ID': 'invalid' } })).status, 400);
    assert.equal((await json<Turn>(await post(`${turnUrl(turn)}/stop`, {}), 200)).status, 'completed');

    store.updateWorkerStatus(codexWorker, 'DISABLED', null);
    try {
      assert.equal((await send(session, body)).status, 'completed');
      assert.equal((await post(`${sessionUrl(session)}/turns`, input('disabled'))).status, 409);
    } finally {
      store.updateWorkerStatus(codexWorker, 'AVAILABLE', null);
    }
    const afterUsage = (await usage()).items[0].localStats;
    assert.equal(probes, 2);
    assert.equal(afterUsage.totalRuns, beforeUsage.totalRuns + 1);
    assert.equal(afterUsage.totalInputTokens, beforeUsage.totalInputTokens + 17);
    assert.equal(afterUsage.totalCachedInputTokens, beforeUsage.totalCachedInputTokens + 4);
    assert.equal(afterUsage.totalOutputTokens, beforeUsage.totalOutputTokens + 9);
  } finally {
    resetCliUsageForTest();
  }
});

test('附件二进制上传、会话隔离、安全下载与预览，Codex 使用验证后的原生图片参数', async () => {
  const session = await newSession();
  const other = await newSession();
  const uploadUrl = `${sessionUrl(session)}/attachments`;
  const upload = (filename: string, mime: string, body: Buffer) => request(uploadUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Attachment-Mime-Type': mime,
      'X-Attachment-Filename': encodeURIComponent(filename) }, body,
  }).then((response) => json<Attachment>(response, 201));
  const image = await upload('仓库 图片.png', 'image/png', png);
  const text = await upload('文档.txt', 'text/plain', Buffer.from('附件正文'));
  const forged = await upload('误报.png', 'image/png', Buffer.from('伪装图片'));
  const deleted = await upload('待删除.txt', 'text/plain', Buffer.from('草稿'));
  assert.equal(image.turnId, null);
  assert.ok(!Object.hasOwn(image, 'filePath'));
  const imageUrl = `${uploadUrl}/${image.id}`;
  const download = await request(imageUrl);
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment; filename\*=UTF-8''/);
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
  const preview = await request(`${imageUrl}/preview`);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('content-disposition') ?? '', /^inline;/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
  assert.equal((await request(`${uploadUrl}/${text.id}/preview`)).status, 415);
  assert.equal((await request(`${uploadUrl}/${forged.id}/preview`)).status, 415);
  assert.equal((await request(`${sessionUrl(other)}/attachments/${image.id}`)).status, 404);
  assert.equal((await post(uploadUrl, {})).status, 415);
  assert.deepEqual(await json(await request(`${uploadUrl}/${deleted.id}`, { method: 'DELETE' }), 200), { ok: true });
  assert.equal((await request(`${uploadUrl}/${deleted.id}`)).status, 404);
  assert.equal((await post(`${sessionUrl(other)}/turns`, input('foreign-attachment', { attachmentIds: [image.id] }))).status, 409);

  const req = { ...input('attachment-only', { message: '', attachmentIds: [image.id, text.id, forged.id],
    model: '指定 Codex', reasoningEffort: 'high' }), cwd: '客户端工作目录', argv: ['--破坏'],
    nativeSessionId: '伪造会话', imagePaths: ['客户端图片路径'], workerId: kimiWorker };
  const turn = await send(session, req);
  assert.deepEqual(turn.attachments.map(({ id, turnId }) => [id, turnId]), [image, text, forged].map(({ id }) => [id, turn.id]));
  assertDone(await events(turn), 'completed');
  const run = await trace('attachment-only');
  assert.deepEqual(run.args, ['app-server', '--listen', 'stdio://']);
  assert.equal(run.cwd, path.join(root, 'standalone-chat-workspaces', session.id));
  assert.equal(run.thread.method, 'thread/start');
  assert.equal(run.thread.params.sandbox, 'read-only');
  assert.equal(run.params.model, '指定 Codex');
  assert.equal(run.params.effort, 'high');
  const filePath = (id: string) => standaloneChatStore.getAttachmentFile(session.id, id)!.filePath;
  assert.deepEqual(run.params.input.slice(1), [{ type: 'localImage', path: filePath(image.id) }]);
  const prompt = run.params.input[0].text;
  assert.match(prompt, /聊天系统提示[\s\S]*本条消息的附件/);
  assert.match(prompt, /AGENT_HUB_DATA_DIR/);
  for (const attachment of [image, text, forged]) {
    const file = filePath(attachment.id);
    assert.ok(prompt.includes(JSON.stringify(path.relative(root, file).split(path.sep).join('/'))));
    assert.ok(!prompt.includes(JSON.stringify(file)));
  }
  assert.doesNotMatch(prompt, /客户端|伪造会话/);
  assert.equal((await request(imageUrl, { method: 'DELETE' })).status, 409);
  assert.equal((await request(imageUrl)).status, 200);

  const next = await send(session, input('resume-good'));
  assertDone(await events(next), 'completed');
  const restored = await trace('resume-good');
  assert.equal(restored.thread.method, 'thread/resume');
  assert.equal(restored.thread.params.threadId, run.threadId);
  assert.equal(restored.cwd, run.cwd);
  const turnPage = await snapshot(`${sessionUrl(session)}?limit=1`);
  assert.deepEqual(turnPage.turns.items.map(({ id }) => id), [next.id]);
  const failed = await send(session, input('resume-failure', { model: '拒绝恢复' }));
  assert.match(assertDone(await events(failed), 'failed').publicError ?? '', /无法恢复已绑定的 CLI 会话/);
  assert.equal(standaloneChatStore.getNativeSessionId(session.id), run.threadId);
  const previous = await snapshot(`${sessionUrl(session)}?limit=1&before=${turnPage.turns.nextCursor}`);
  assert.deepEqual(previous.turns.items.map(({ id }) => id), [turn.id]);
  assert.equal((await request(`${sessionUrl(other)}?before=${turn.id}`)).status, 400);
  assert.equal((await request(`${sessionUrl(other)}/turns/${turn.id}/events`)).status, 404);
});

test('Kimi 每轮要求信任，Agy 固定档位覆盖请求强度，错误配置在启动前拒绝', async () => {
  const kimi = await newSession(kimiWorker);
  assert.equal((await post(`${sessionUrl(kimi)}/turns`, input('untrusted'))).status, 400);
  assert.equal((await post(`${sessionUrl(kimi)}/turns`, input('untrusted-false', { kimiLocalTrustConfirmed: false }))).status, 400);
  assert.equal((await snapshot(sessionUrl(kimi))).turns.items.length, 0);
  const turn = await send(kimi, input('kimi', { model: '指定 Kimi', reasoningEffort: 'low', kimiLocalTrustConfirmed: true }));
  assertDone(await events(turn), 'completed');
  const kimiRun = await trace('kimi');
  assert.match(kimiRun.args[1], /只读模式约束[\s\S]*聊天系统提示[\s\S]*用例=kimi/);
  assert.deepEqual(kimiRun.args.slice(2), ['--output-format', 'stream-json', '-m', '指定 Kimi']);
  assert.equal(kimiRun.effort, 'low');
  assert.equal((await post(`${sessionUrl(kimi)}/turns`, input('untrusted-second'))).status, 400);

  const agy = await newSession(agyWorker);
  for (const invalid of [{ model: '换行\n模型' }, { reasoningEffort: '无效强度' }, { kimiLocalTrustConfirmed: 'true' }]) {
    assert.equal((await post(`${sessionUrl(agy)}/turns`, { ...input('invalid'), ...invalid })).status, 400);
  }
  const agyTurn = await send(agy, input('agy', { model: '固定模型-low', reasoningEffort: 'high' }));
  assertDone(await events(agyTurn), 'completed');
  const agyRun = await trace('agy');
  assert.deepEqual(agyRun.args, ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--mode', 'plan', '--model', '固定模型-low']);
  assert.match(agyRun.frame.message.content, /无头只读约束[\s\S]*聊天系统提示[\s\S]*用例=agy/);
  const rows = db.prepare(`SELECT engine, model, reasoning_effort, input_tokens, cached_input_tokens, output_tokens
    FROM cli_usage_records WHERE source = ? AND worker_id IN (?, ?) ORDER BY id`).all('standalone_chat', kimiWorker, agyWorker);
  assert.deepEqual(rows.map((row) => Object.values(row)), [
    ['kimi', '指定 Kimi', 'low', 17, 4, 9], ['agy', '固定模型-low', 'low', 17, 4, 9],
  ]);
});

test('超时和 CLI 退出均只产生一个终态并交接名额', { timeout: 16_000 }, async (t: TestContext) => {
  const timed = await startApp({ runTimeoutMs: 1_500 });
  t.after(() => timed.app.close());
  const session = await newSession(codexWorker, timed.origin);
  const turn = await send(session, input('hold-timeout'), timed.origin);
  await until(() => trace('hold-timeout'));
  const failure = await send(await newSession(), input('failure'));
  assert.match(assertDone(await events(turn, '', {}, timed.origin), 'failed').publicError ?? '', /超时/);
  assert.match(assertDone(await events(failure), 'failed').publicError ?? '', /退出/);
  const subsequent = await send(session, input('after-timeout'), timed.origin);
  assertDone(await events(subsequent, '', {}, timed.origin), 'completed');
});

test('关闭应用释放仍在订阅的 SSE 连接并收口运行中的轮次', { timeout: 10_000 }, async (t) => {
  const closing = await startApp();
  t.after(() => closing.app.close());
  const session = await newSession(codexWorker, closing.origin);
  const turn = await send(session, input('hold-app-close'), closing.origin);
  await until(() => trace('hold-app-close'));
  const stream = await request(`${turnUrl(turn)}/events`, {}, closing.origin);
  const reader = stream.body!.getReader();
  assert.equal((await reader.read()).done, false);
  const disconnected = (async () => {
    try {
      while (!(await reader.read()).done) { /* 等待服务关闭连接。 */ }
    } catch (error) {
      assert.equal((error as Error).name, 'TypeError');
    }
  })();
  await closing.app.close();
  await disconnected;
  assertDone(await events(turn), 'interrupted');
});

test('实际服务启动只把独立聊天未完成轮次标记为中断，重复重启不追加终态', { timeout: 25_000 }, async () => {
  const completed = await send(await newSession(), input('before-restart'));
  const before = await events(completed);
  const a = standaloneChatStore.createSession(codexWorker);
  const b = standaloneChatStore.createSession(codexWorker);
  const queued = standaloneChatStore.sendTurn(a.id, input('restart-queued')).turn;
  const running = standaloneChatStore.sendTurn(b.id, input('restart-running')).turn;
  standaloneChatStore.startTurn(b.id, running.id);
  standaloneChatStore.appendTurnEvent(b.id, running.id, { kind: 'assistantDelta', data: { text: '重启前的正文' } });

  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  for (let restart = 0; restart < 2; restart++) {
    const child = spawn(process.execPath, ['--import', 'tsx', entry], {
      env: { ...process.env, PORT: '0', USERPROFILE: root, HOME: root, CODEX_HOME: root, KIMI_CODE_HOME: root },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    try {
      const origin = await until(() => {
        assert.equal(child.exitCode, null, output);
        return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      });
      assert.deepEqual(await events(completed, '', {}, origin), before);
      assertDone(await events(queued, '', {}, origin), 'interrupted');
      const history = await events(running, '?after=2', {}, origin);
      assertDone(history, 'interrupted');
      assert.deepEqual(history[0].data, { text: '重启前的正文' });
      assert.equal((await send(b, input('restart-running'), origin)).status, 'interrupted');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
  }
  assert.equal(await trace('restart-queued'), undefined);
  assert.equal(await trace('restart-running'), undefined);
});
