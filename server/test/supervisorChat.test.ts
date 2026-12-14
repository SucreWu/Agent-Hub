import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { SupervisorCliResult } from '../src/adapters/supervisorCli.js';
import type { TaskMessage } from '../src/types.js';

const sandbox = await mkdtemp(path.join(os.tmpdir(), 'agent-hub-chat-http-'));
const repoDir = path.join(sandbox, 'repo');
const oldDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = sandbox;
const { db, store } = await import('../src/db.js');
const { ChatRequestError, SupervisorChat, publicChatMessage } = await import('../src/supervisorChat.js');
const { requestWorkerSlot } = await import('../src/workerSlots.js');
const serverEntry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const sockets = new Set<WebSocket>();
const action = {
  type: 'update_proposal',
  proposalMarkdown: '已经确认的方案',
};
const actionText = '\n```hub-action\n' + JSON.stringify(action) + '\n```';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aI2sAAAAASUVORK5CYII=', 'base64');

const fakeCodex = String.raw`
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const data = process.env.AGENT_HUB_DATA_DIR;
const input = createInterface({ input: process.stdin });
const turnId = randomUUID();
const release = new Set();
let threadId;
let label;
let ended = false;
function send(frame) { process.stdout.write(JSON.stringify(frame) + '\n'); }
function reply(id, result) { send({ id, result }); }
function delta(text) {
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: '助手', delta: text } });
}
function finish(status = 'completed') {
  if (ended) return;
  ended = true;
  const text = '首段 ' + label + '。最终答复' + process.env.FAKE_HUB_ACTION;
  const items = [{ id: '助手', type: 'agentMessage', phase: 'final_answer', text }];
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, items } } });
}
function afterRelease(name, run) {
  const timer = setInterval(() => {
    if (!existsSync(join(data, name))) return;
    clearInterval(timer);
    release.delete(timer);
    run();
  }, 10);
  release.add(timer);
}
function trace(frame) {
  appendFileSync(join(data, 'trace.jsonl'), JSON.stringify(frame) + '\n');
}
input.on('close', () => {
  for (const timer of release) clearInterval(timer);
});
input.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') reply(id, {});
  if (method === 'thread/start' || method === 'thread/resume') {
    threadId = params.threadId || randomUUID();
    reply(id, { thread: { id: threadId } });
  }
  if (method === 'turn/start') {
    label = params.input[0].text.match(/试题：([^\n]+)/)?.[1] ?? '仅附件';
    trace({ label, threadId, turnId, cwd: params.cwd, input: params.input, method, sandbox: params.sandboxPolicy });
    reply(id, { turn: { id: turnId } });
    delta('首段 ' + label + '。');
    if (label.startsWith('等待')) afterRelease(label, finish);
    else if (label === '运行失败') finish('failed');
    else finish();
  }
  if (method === 'turn/steer') {
    trace({ label, turnId, method, expected: params.expectedTurnId, input: params.input });
    const text = params.input[0].text;
    if (text.includes('断线')) {
      process.exit(7);
    } else if (text.includes('结束竞态')) {
      finish();
      afterRelease('追加回执', () => reply(id, { turnId }));
    } else if (text.includes('重启前')) {
      return;
    } else if (text.includes('拒绝')) {
      send({ id, error: { code: -32000, message: '模拟拒绝' } });
    } else {
      reply(id, { turnId });
    }
  }
});`;

let service: ChildProcess | undefined;
let origin = '';
let repoId: string;

async function until<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
  const end = Date.now() + 8_000;
  do {
    const value = await check();
    if (value) return value;
    await delay(15);
  } while (Date.now() < end);
  throw new Error('等待测试条件超时');
}

async function startService() {
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    env: { ...process.env, PORT: '0', FAKE_HUB_ACTION: actionText },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  service = child;
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  origin = await until(() => {
    if (child.exitCode !== null) throw new Error('测试服务启动失败：' + output);
    return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  });
}

async function stopService() {
  for (const socket of sockets) socket.close();
  sockets.clear();
  if (service && service.exitCode === null && service.signalCode === null) {
    const stopped = once(service, 'exit');
    service.kill();
    await stopped;
  }
  service = undefined;
}

before(async () => {
  await mkdir(repoDir);
  await writeFile(path.join(repoDir, 'app-server'), fakeCodex, 'utf8');
  repoId = store.createRepo({ name: '模拟仓库', path: repoDir }).id;
  const worker = store.upsertWorker(codexTestWorker('codex-reviewer', 'read-only'));
  store.upsertWorker({ ...worker, id: '另一个工人', commandPath: process.execPath });
  await startService();
});

after(async () => {
  await stopService();
  db.close();
  if (oldDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = oldDataDir;
  await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function newTask() {
  return store.createTask({ repoId, title: '监工对话集成测试', requirement: '核查顺序与回执' }).id;
}

function api(task: string, suffix: string) {
  return origin + '/api/tasks/' + task + suffix;
}

async function read(task: string, suffix: string) {
  const response = await fetch(api(task, suffix));
  assert.equal(response.status, 200);
  return response.json();
}

function post(task: string, suffix: string, body: object) {
  return fetch(api(task, suffix), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function queue(task: string, requestId: string, label?: string, fields: object = {}) {
  const response = await post(task, '/chat', {
    delivery: 'queue', requestId, ...(label && { message: '试题：' + label }), ...fields,
  });
  assert.equal(response.status, 202);
  const result = await response.json();
  assert.equal(result.status, 'queued');
  return result.message;
}

function steer(task: string, requestId: string, turnId: string, message: string, fields: object = {}) {
  return post(task, '/chat', { delivery: 'steer', requestId, expectedTurnId: turnId, message, ...fields });
}

async function waitStatus(task: string, requestId: string, status: string) {
  return until(async () => (await read(task, '/messages')).find((item: TaskMessage) =>
    item.requestId === requestId && item.deliveryStatus === status));
}

async function trace() {
  return (await readFile(path.join(sandbox, 'trace.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

function allow(name: string) {
  return writeFile(path.join(sandbox, name), '', 'utf8');
}

interface ChatEvent {
  type: string;
  payload: { taskId: string; turnId: string; streamId: string; seq: number; status?: string; text?: string };
}

async function subscribe() {
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
  sockets.add(socket);
  const events: ChatEvent[] = [];
  socket.addEventListener('message', (event) => events.push(JSON.parse(event.data)));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('测试 WebSocket 连接失败')), { once: true });
  });
  return { events, close: () => { socket.close(); sockets.delete(socket); } };
}

test('双客户端并发 FIFO、重复请求、首段流式回复和重连快照', { timeout: 20_000 }, async () => {
  const task = newTask();
  const ws = await subscribe();
  const first = await queue(task, '首轮', '等待首轮');
  const delta = await until(() => ws.events.find(({ type, payload }) => type === 'chatDelta' && payload.turnId === first.turnId));
  assert.equal(delta.payload.text, '首段 等待首轮。');
  assert.equal((await read(task, '/messages')).some((msg: TaskMessage) => msg.role === 'assistant'), false);
  assert.equal((await fetch(api(task, ''), { method: 'DELETE' })).status, 409);
  assert.equal((await post(task, '/approve', {})).status, 409);
  assert.equal((await post(task, '/reset-proposal', {})).status, 409);
  assert.equal((await post(task, '/actions', action)).status, 409);

  const submitted = await Promise.all([
    queue(task, '甲', '并发甲', { workerId: '另一个工人' }),
    queue(task, '乙', '并发乙'),
  ]);
  const fifo = submitted.sort((a, b) => a.id - b.id);
  const duplicate = await queue(task, '甲', '应保持首次提交', { workerId: '不存在' });
  assert.equal(duplicate.id, submitted.find((entry) => entry.requestId === '甲').id);

  ws.close();
  const reconnected = await subscribe();
  const snapshot = await read(task, '/chat');
  assert.equal(snapshot.streamId, delta.payload.streamId);
  assert.equal(snapshot.activeTurn.turnId, first.turnId);
  assert.equal(snapshot.activeTurn.partialText, delta.payload.text);
  assert.equal(snapshot.activeTurn.steer, 'ready');
  assert.deepEqual(snapshot.queue.map((item: { messageId: number }) => item.messageId), fifo.map((item) => item.id));
  await allow('等待首轮');
  for (const entry of [first, ...fifo]) await waitStatus(task, entry.requestId, 'completed');
  await until(() => reconnected.events.some(({ type, payload }) =>
    type === 'chatState' && payload.turnId === fifo.at(-1).turnId && payload.status === 'completed'));
  const transitions = reconnected.events.filter(({ type, payload }) =>
    type === 'chatState' && payload.taskId === task && payload.turnId !== first.turnId && payload.status === 'running');
  const running = [...new Set(transitions.map(({ payload }) => payload.turnId))];
  assert.deepEqual(running, fifo.map((item) => item.turnId));
  const afterSnapshot = reconnected.events
    .filter(({ type, payload }) => type.startsWith('chat') && payload.taskId === task)
    .map(({ payload }) => payload.seq);
  assert.ok(afterSnapshot.every((seq, index) => seq > (afterSnapshot[index - 1] ?? snapshot.seq)));
  const messages = await read(task, '/messages');
  assert.equal(messages.filter((msg: TaskMessage) => msg.role === 'user').length, 3);
  assert.ok(messages.filter((msg: TaskMessage) => msg.role === 'assistant').every((msg: TaskMessage) =>
    msg.content.includes('最终答复') && msg.action?.type === action.type));
  reconnected.close();
});

test('追加绑定同一 CLI 轮次，结束竞态、重试、拒绝与送达未知', { timeout: 20_000 }, async () => {
  const task = newTask();
  const first = await queue(task, '活动', '等待追加');
  await until(async () => (await read(task, '/chat')).activeTurn?.steer === 'ready');
  assert.equal((await steer(task, '无关轮次', '错误轮次', '补充')).status, 409);
  const wrongTarget = await steer(task, '错误工人', first.turnId, '补充', { workerId: '另一个工人' });
  assert.equal((await wrongTarget.json()).code, 'TURN_TARGET_MISMATCH');
  const rejected = await steer(task, '拒绝', first.turnId, '模拟拒绝');
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).status, 'rejected');
  const queued = await queue(task, '次轮', '等待断线');
  const racing = steer(task, '结束竞态', first.turnId, '结束竞态');
  await until(async () => (await read(task, '/chat')).activeTurn?.steer === 'ending');
  const duplicate = await steer(task, '结束竞态', first.turnId, '重复提交');
  assert.equal(duplicate.status, 202);
  assert.equal((await duplicate.json()).status, 'sending');
  const stale = await steer(task, '关闭入口', first.turnId, '补充');
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'TURN_EXPIRED');
  await allow('追加回执');
  const accepted = await racing;
  assert.equal(accepted.status, 200);
  const acceptedBody = await accepted.json();
  assert.equal(acceptedBody.status, 'accepted');
  assert.equal(acceptedBody.message.turnId, first.turnId);
  const acceptedAgain = await steer(task, '结束竞态', first.turnId, '重试');
  assert.equal((await acceptedAgain.json()).message.id, acceptedBody.message.id);
  const sent = (await trace()).filter((entry) => entry.method === 'turn/steer' && entry.label === '等待追加');
  assert.equal(sent.length, 2);
  assert.ok(sent.every(({ turnId, expected }) => expected === turnId && turnId !== first.turnId));

  await until(async () => {
    const { activeTurn } = await read(task, '/chat');
    return activeTurn?.turnId === queued.turnId && activeTurn.steer === 'ready';
  });
  await queue(task, '下一条', '异常后继续');
  const unknown = await steer(task, '断线', queued.turnId, '触发断线');
  assert.equal(unknown.status, 202);
  const unknownBody = await unknown.json();
  assert.equal(unknownBody.status, 'unknown');
  await waitStatus(task, '次轮', 'failed');
  await waitStatus(task, '下一条', 'completed');
  const replay = await steer(task, '断线', queued.turnId, '触发断线');
  assert.deepEqual(await replay.json(), unknownBody);
  assert.equal((await trace()).filter((entry) => entry.method === 'turn/steer' && entry.label === '等待断线').length, 1);
});

test('重启中断运行轮次，恢复待处理项并保留未确认追加', { timeout: 20_000 }, async () => {
  const task = newTask();
  const first = await queue(task, '已开始', '等待服务重启');
  await until(async () => (await read(task, '/chat')).activeTurn?.steer === 'ready');
  const previousStream = (await read(task, '/chat')).streamId;
  await queue(task, '待开始', '重启后执行');
  const early = steer(task, '待确认', first.turnId, '重启前追加').catch(() => undefined);
  await waitStatus(task, '待确认', 'sending');
  await until(async () => (await trace()).find((entry) => entry.method === 'turn/steer' && entry.label === '等待服务重启'));
  await stopService();
  await early;
  await startService();
  assert.notEqual((await read(task, '/chat')).streamId, previousStream);
  await waitStatus(task, '已开始', 'interrupted');
  await waitStatus(task, '待开始', 'completed');
  const retry = await steer(task, '待确认', first.turnId, '重启前追加');
  assert.equal((await retry.json()).status, 'unknown');
  const rows = await trace();
  assert.equal(rows.filter((entry) => entry.method === 'turn/start' && entry.label === '等待服务重启').length, 1);
  assert.equal(rows.filter((entry) => entry.method === 'turn/start' && entry.label === '重启后执行').length, 1);
  assert.equal(rows.filter((entry) => entry.method === 'turn/steer' && entry.label === '等待服务重启').length, 1);
});

test('会话按目标隔离，领取时重新检查工人和工作树', { timeout: 20_000 }, async () => {
  const task = newTask();
  const other = newTask();
  const [subtask, stalePath] = store.replaceSubtasks(task, [
    { title: '关注子任务', prompt: '单独检查', workerId: 'codex-reviewer' },
    { title: '工作树失效', prompt: '运行前验证', workerId: 'codex-reviewer' },
  ]);
  const worktree = path.join(sandbox, 'worktree');
  const missing = path.join(sandbox, '将失效的工作树');
  await mkdir(worktree);
  await mkdir(missing);
  await writeFile(path.join(worktree, 'app-server'), fakeCodex, 'utf8');
  store.updateSubtask(subtask.id, { worktreePath: worktree });
  store.updateSubtask(stalePath.id, { worktreePath: missing });
  await queue(task, '占用', '等待固定目标');
  await queue(task, '缺工作树', '工作树失效', { subtaskId: stalePath.id });
  await queue(task, '工人不可用', '工人失效', { workerId: '另一个工人' });
  await queue(task, '子任务甲', '读取子任务甲', { subtaskId: subtask.id });
  await queue(task, '子任务乙', '读取子任务乙', { subtaskId: subtask.id });
  await until(async () => (await read(task, '/chat')).activeTurn?.steer === 'ready');
  await queue(other, '另一任务', '读取另一任务');
  await until(async () => (await read(other, '/chat')).activeTurn?.steer === 'starting');
  assert.equal((await trace()).some((row) => row.label === '读取另一任务'), false);
  store.updateWorkerStatus('另一个工人', 'DISABLED', null, null);
  await rm(missing, { recursive: true });
  await allow('等待固定目标');
  await waitStatus(other, '另一任务', 'completed');
  await waitStatus(task, '缺工作树', 'failed');
  await waitStatus(task, '工人不可用', 'failed');
  await waitStatus(task, '子任务乙', 'completed');
  store.updateWorkerStatus('另一个工人', 'AVAILABLE', null, null);
  await queue(task, '另一工人', '读取另一工人', { workerId: '另一个工人', subtaskId: subtask.id });
  await waitStatus(task, '另一工人', 'completed');
  const rows = await trace();
  const target = rows.find(({ label }) => label === '读取子任务甲');
  assert.equal(path.relative(worktree, target.cwd), '');
  assert.equal(rows.find(({ label }) => label === '读取子任务乙').threadId, target.threadId);
  for (const label of ['等待固定目标', '读取另一工人', '读取另一任务']) {
    assert.notEqual(rows.find((row) => row.label === label).threadId, target.threadId);
  }
  assert.equal(rows.some(({ label }) => label === '工作树失效' || label === '工人失效'), false);
  assert.doesNotMatch(JSON.stringify(await read(task, '/messages')), new RegExp(target.threadId));
});

test('聊天附件只在同任务绑定和访问，栅格预览、草稿删除、旧附件入口', { timeout: 20_000 }, async () => {
  const task = newTask();
  const other = newTask();
  function upload(bytes: Buffer, mimeType: string, requestOrigin = origin, filename = '现场.png') {
    return fetch(api(task, '/chatAttachments'), {
      method: 'POST',
      headers: {
        Origin: requestOrigin, 'Content-Type': 'application/octet-stream',
        'X-Attachment-Filename': encodeURIComponent(filename), 'X-Attachment-Mime-Type': mimeType,
      },
      body: bytes,
    });
  }
  assert.equal((await upload(png, 'image/png', 'http://example.test')).status, 403);
  assert.equal((await upload(png, 'image/png', origin, '../现场.png')).status, 400);
  const uploaded = await upload(png, 'image/png');
  assert.equal(uploaded.status, 201);
  const image = await uploaded.json();
  assert.equal(Object.hasOwn(image, 'filePath'), false);
  const endpoint = '/chatAttachments/' + image.id;
  assert.equal((await fetch(api(other, endpoint))).status, 404);
  assert.equal((await fetch(api(task, endpoint), { headers: { Origin: 'http://example.test' } })).status, 403);
  const fetched = await fetch(api(task, endpoint));
  assert.match(fetched.headers.get('Content-Disposition')!, /^attachment/);
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), png);
  const preview = await fetch(api(task, endpoint + '/preview'));
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('Content-Disposition')!, /^inline/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
  const draft = await (await upload(Buffer.from('<svg/>'), 'image/png')).json();
  const draftPath = '/chatAttachments/' + draft.id;
  assert.equal((await fetch(api(task, draftPath + '/preview'))).status, 415);
  assert.equal((await fetch(api(task, draftPath), { method: 'DELETE' })).status, 200);
  const big = Buffer.alloc(2 * 1024 * 1024);
  const large = await upload(big, 'application/octet-stream', origin, '流式记录.bin');
  assert.equal(large.status, 201);
  assert.equal((await large.json()).size, big.length);

  const foreign = await post(other, '/chat', { delivery: 'queue', requestId: '跨任务', attachmentIds: [image.id] });
  assert.equal(foreign.status, 409);
  const invalid = await post(task, '/chat', { delivery: 'queue', requestId: '空白', message: ' ' });
  assert.equal(invalid.status, 400);
  const message = await queue(task, '仅附件', undefined, { attachmentIds: [image.id] });
  assert.deepEqual(message.attachments, [image]);
  assert.equal((await fetch(api(task, endpoint), { method: 'DELETE' })).status, 409);
  await waitStatus(task, '仅附件', 'completed');
  const row = (await trace()).find(({ label }) => label === '仅附件');
  assert.equal(row.input[1].type, 'localImage');
  assert.ok(row.input[0].text.includes(JSON.stringify('chat-attachments/' + image.id + '.png')));
  assert.ok(!row.input[0].text.includes(JSON.stringify(row.input[1].path)));
  assert.deepEqual((await read(task, '/messages'))[0].attachments, [image]);
  assert.deepEqual(await read(task, '/attachments'), []);
  const active = await queue(task, '等待附件', '等待附件');
  await until(async () => (await read(task, '/chat')).activeTurn?.steer === 'ready');
  const addition = await (await upload(png, 'image/png')).json();
  const appended = await steer(task, '附件追加', active.turnId, '', { attachmentIds: [addition.id] });
  assert.equal(appended.status, 200);
  assert.deepEqual((await appended.json()).message.attachments, [addition]);
  const followup = (await trace()).find(({ label, method }) => label === '等待附件' && method === 'turn/steer');
  assert.ok(followup.input[0].text.includes(JSON.stringify('chat-attachments/' + addition.id + '.png')));
  assert.ok(!followup.input[0].text.includes(JSON.stringify(followup.input[1].path)));
  await allow('等待附件');
  await waitStatus(task, '等待附件', 'completed');

  const legacy = await post(task, '/attachments', {
    filename: '旧入口.txt', mimeType: 'text/plain', contentBase64: Buffer.from('老资料').toString('base64'),
  });
  assert.equal(legacy.status, 201);
  const saved = await legacy.json();
  assert.deepEqual(await read(task, '/attachments'), [saved]);
  assert.equal(await (await fetch(origin + '/api/attachments/' + saved.id)).text(), '老资料');
});

test('只读节点与封存成果拒绝原地续聊，可写工人的监工咨询使用只读沙箱', async () => {
  const task = newTask();
  const workerId = store.upsertWorker(codexTestWorker('可写监工')).id;
  const sites = store.replaceSubtasks(task, [
    { title: '代码审查', prompt: '检查', workerId, kind: 'review', ownedPaths: [] },
    { title: '执行验证', prompt: '验证', workerId, kind: 'verify', ownedPaths: [] },
    { title: '已封存的修改', prompt: '完成修改', workerId, kind: 'implement', ownedPaths: ['result.txt'] },
  ]);
  for (const site of sites) {
    store.updateSubtask(site.id, {
      status: site.kind === 'implement' ? 'DONE' : 'FAILED', sessionId: '开发会话', worktreePath: repoDir,
    });
    const resume = await post(task, '/chat', { mode: 'subtask_resume', subtaskId: site.id, message: '继续执行' });
    assert.equal(resume.status, 409);
    assert.match((await resume.json()).error, /只读监工咨询/);
  }
  assert.deepEqual(store.listMessages(task), []);
  const ask = await post(task, '/chat', { workerId, subtaskId: sites[0].id, message: '试题：只读咨询' });
  assert.equal(ask.status, 200);
  const turn = (await trace()).find((entry) => entry.label === '只读咨询');
  assert.deepEqual(turn.sandbox, { type: 'readOnly', networkAccess: false });
  assert.notEqual(turn.threadId, '开发会话');
});

test('旧问答接收最终消息，子任务续接保持原 CLI 与回写契约', { timeout: 20_000 }, async () => {
  const task = newTask();
  const response = await post(task, '/chat', { message: '试题：旧问答', mode: 'diagnose' });
  assert.equal(response.status, 200);
  const final = await response.json();
  assert.equal(final.role, 'assistant');
  assert.equal(final.requestId, undefined);
  assert.equal(final.delivery, undefined);
  const { binding, receipt, ...offered } = final.action;
  assert.deepEqual(offered, action);
  assert.equal(receipt.status, 'offered');
  assert.equal(binding.proposalVersion, store.getTask(task)!.proposalVersion);
  assert.deepEqual((await read(task, '/messages')).at(-1).action.binding, binding);
  assert.equal((await read(task, '/chat-sessions'))[0].workerId, 'codex-reviewer');
  assert.equal((await fetch(api(task, '/chat-sessions/codex-reviewer'), { method: 'DELETE' })).status, 200);
  assert.deepEqual(await read(task, '/chat-sessions'), []);
  const failed = await post(task, '/chat', { message: '试题：运行失败' });
  assert.equal(failed.status, 502);
  assert.equal((await read(task, '/messages')).at(-1).action, undefined);

  const workerId = store.upsertWorker(codexTestWorker('续接开发工人')).id;
  const [subtask] = store.replaceSubtasks(task, [{ title: '续接子任务', prompt: '修改', workerId, ownedPaths: ['result.txt'] }]);
  await writeFile(path.join(repoDir, 'exec'), String.raw`
    const { existsSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    const data = process.env.AGENT_HUB_DATA_DIR;
    process.stdin.resume();
    process.stdin.on('end', () => {
      writeFileSync(join(data, '子任务已开始'), '');
      const timer = setInterval(() => {
        if (!existsSync(join(data, '允许子任务结束'))) return;
        clearInterval(timer);
        console.log(JSON.stringify({ type: 'thread.started', thread_id: process.argv.at(-2) }));
        console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '原子任务继续执行' } }));
      }, 10);
      setTimeout(() => clearInterval(timer), 10000).unref();
    });`, 'utf8');
  store.updateSubtask(subtask.id, { sessionId: '原子任务会话', worktreePath: repoDir });
  const resumeInput = { message: '继续', mode: 'subtask_resume', subtaskId: subtask.id };
  const pendingResume = post(task, '/chat', resumeInput);
  await until(() => readFile(path.join(sandbox, '子任务已开始')).catch(() => undefined));
  assert.equal((await post(task, '/chat', resumeInput)).status, 409);
  assert.equal((await fetch(api(task, ''), { method: 'DELETE' })).status, 409);
  const queued = await queue(task, '续接后咨询', '续接后咨询');
  const waiting = await read(task, '/chat');
  assert.equal(waiting.activeTurn, null);
  assert.equal(waiting.queue[0].turnId, queued.turnId);
  await allow('允许子任务结束');
  const resumed = await pendingResume;
  assert.equal(resumed.status, 200);
  const answer = await resumed.json();
  assert.equal(answer.content, '原子任务继续执行');
  assert.equal(answer.mode, 'subtask_resume');
  assert.equal(answer.turnId, undefined);
  assert.equal(store.getSubtask(subtask.id)?.sessionId, '原子任务会话');
  assert.equal(store.getSubtask(subtask.id)?.lastOutput, answer.content);
  await waitStatus(task, '续接后咨询', 'completed');
});

test('无原生沙箱的监工只接收仓库或子任务现场副本，异常启动也清理副本', async () => {
  const task = newTask();
  const worker = store.upsertWorker({
    ...store.getWorker('codex-reviewer')!, id: 'kimi-site', engine: 'kimi', commandPath: process.execPath,
  });
  const [site] = store.replaceSubtasks(task, [{ title: '修改', workerId: worker.id, prompt: '检查', ownedPaths: [] }]);
  const worktree = path.join(sandbox, '待诊断的工作树');
  const external = path.join(sandbox, '无关目录');
  await mkdir(worktree);
  await mkdir(external);
  await writeFile(path.join(external, '无关文件'), '不应复制');
  await writeFile(path.join(repoDir, '现场.txt'), '仓库文件');
  await writeFile(path.join(worktree, '现场.txt'), '未提交的修改');
  await writeFile(path.join(worktree, '.git'), '外部 Git 元数据');
  await writeFile(path.join(worktree, '.env.local'), '模拟敏感配置');
  await writeFile(path.join(worktree, 'credentials.json'), '{}');
  await symlink(external, path.join(worktree, '链接'), process.platform === 'win32' ? 'junction' : 'dir');
  store.updateSubtask(site.id, { worktreePath: worktree });
  let copy = '';
  let fail = false;
  const runtime = new SupervisorChat({
    blocked: () => false, emit: () => {}, finalMessage: publicChatMessage, log: () => {},
    prepare: (message) => ({
      worker, cwd: message.subtaskId ? store.getSubtask(message.subtaskId)!.worktreePath! : repoDir,
      prompt: '诊断', onText: () => {},
    }),
    start: ({ cwd, prompt }) => {
      copy = cwd;
      assert.match(prompt, /现场文件副本/);
      assert.notEqual(cwd, repoDir);
      assert.notEqual(cwd, worktree);
      for (const name of ['.git', '.env.local', 'credentials.json', '链接']) assert.equal(existsSync(path.join(cwd, name)), false);
      const file = path.join(cwd, '现场.txt');
      const finalMessage = readFileSync(file, 'utf8');
      writeFileSync(file, '模拟修改');
      if (fail) throw new Error('模拟启动失败');
      return {
        appendMode: 'queue_only', getActiveTurn: () => ({ sessionId: null, turnId: null }),
        append: async () => { throw new Error('不支持追加'); }, dispose: async () => {},
        result: Promise.resolve({ exitCode: 0, sessionId: null, finalMessage }),
      };
    },
  });
  const ask = (requestId: string, subtaskId: string | null) => runtime.waitForReply(task, {
    requestId, subtaskId, workerId: worker.id, mode: 'diagnose', content: '检查', deliveryMode: 'immediate',
  });
  assert.equal((await ask('检查仓库', null)).content, '仓库文件');
  assert.equal(existsSync(copy), false);
  const repoCopy = copy;
  assert.equal((await ask('检查工作树', site.id)).content, '未提交的修改');
  assert.notEqual(copy, repoCopy);
  assert.equal(existsSync(copy), false);
  const worktreeCopy = copy;
  await writeFile(path.join(worktree, '现场.txt'), '第二轮的新修改');
  assert.equal((await ask('再次检查工作树', site.id)).content, '第二轮的新修改');
  assert.equal(copy, worktreeCopy);
  fail = true;
  await assert.rejects(ask('异常清理', site.id), /模拟启动失败/);
  assert.equal(existsSync(copy), false);
  assert.equal(await readFile(path.join(repoDir, '现场.txt'), 'utf8'), '仓库文件');
  assert.equal(await readFile(path.join(worktree, '现场.txt'), 'utf8'), '第二轮的新修改');
});

test('监工等待同一工人名额，取得名额后只支持排队的适配器拒绝追加且不入队', { timeout: 10_000 }, async () => {
  const task = newTask();
  const worker = store.upsertWorker({
    ...store.getWorker('codex-reviewer')!, id: 'kimi-coder', engine: 'kimi', commandPath: process.execPath,
  });
  let finish!: (result: SupervisorCliResult) => void;
  const result = new Promise<SupervisorCliResult>((resolve) => { finish = resolve; });
  const runtime = new SupervisorChat({
    blocked: () => false,
    prepare: () => ({ worker, cwd: repoDir, prompt: '检查', onText: () => {} }),
    emit: () => {},
    finalMessage: publicChatMessage,
    log: () => {},
    start: () => ({
      appendMode: 'queue_only', getActiveTurn: () => ({ sessionId: '只读会话', turnId: null }),
      append: async () => { throw new Error('排队适配器不应收到追加'); },
      result, dispose: async () => {},
    }),
  });
  const release = await requestWorkerSlot(worker.id, () => 1).ready;
  const { message } = runtime.enqueue(task, {
    requestId: '排队工人', subtaskId: null, workerId: worker.id, mode: 'diagnose', content: '检查', deliveryMode: 'queue',
  });
  try {
    await until(() => Boolean(runtime.snapshot(task).activeTurn));
    assert.equal(runtime.snapshot(task).activeTurn?.steer, 'starting');
  } finally {
    release();
  }
  await until(() => runtime.snapshot(task).activeTurn?.steer === 'queue_only');
  await assert.rejects(runtime.steer(task, {
    delivery: 'steer', requestId: '不支持追加', message: '补充内容', expectedTurnId: message.turnId,
  }), (error) => error instanceof ChatRequestError && error.statusCode === 409 && error.code === 'STEER_UNSUPPORTED');
  assert.equal(store.getMessageByRequestId(task, '不支持追加'), null);
  finish({ exitCode: 0, sessionId: '只读会话', finalMessage: '完成' });
  await until(() => store.getMessageByRequestId(task, '排队工人')?.deliveryStatus === 'completed');
  const next = requestWorkerSlot(worker.id, () => 1);
  assert.equal(next.queued, false);
  (await next.ready)();
});
