import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import type { StandaloneChatCliOptions, StandaloneChatCliResult } from '../src/adapters/standaloneChatCli.js';
import type { SupervisorAppendMode, SupervisorAppendReceipt, SupervisorCliInput } from '../src/adapters/supervisorCli.js';
import type { Page, Session, SteerCapability, Turn, TurnSteer } from '../src/standaloneChat/contracts.js';

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hub-chat-queue-steer-')));
const previous = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = root;
const { db, migrateStandaloneChatStore, store } = await import('../src/db.js');
const { registerApplication } = await import('../src/application.js');
const { MAX_TURN_EVENT_BYTES, StandaloneChatStore, standaloneChatStore } = await import('../src/standaloneChat/store.js');
const { requestWorkerSlot } = await import('../src/workerSlots.js');
const sessions = '/api/chatSessions';

after(async () => {
  db.close();
  if (previous === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = previous;
  await rm(root, { recursive: true, force: true });
});

const message = (requestId: string, attachmentIds: string[] = []) => ({
  requestId, message: `消息 ${requestId}`, attachmentIds,
});
const turnUrl = (turn: Turn) => `${sessions}/${turn.sessionId}/turns/${turn.id}`;
const steerUrl = (turn: Turn) => `${turnUrl(turn)}/steers`;

async function until<T>(read: () => T | Promise<T>): Promise<NonNullable<T>> {
  const end = Date.now() + 3000;
  do {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await delay(10);
  } while (Date.now() < end);
  throw new Error('等待独立聊天状态超时');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeRun(options: StandaloneChatCliOptions, appendMode: SupervisorAppendMode) {
  const result = deferred<StandaloneChatCliResult>();
  let boundTurnId: string | null = null;
  const run = {
    options,
    appended: [] as SupervisorCliInput[],
    receipt: undefined as Promise<SupervisorAppendReceipt> | undefined,
    stopCalls: 0,
    bind: () => { boundTurnId = '原生轮次'; },
    complete(nativeSessionId: string) {
      boundTurnId = null;
      result.resolve({ exitCode: 0, nativeSessionId, finalText: '已完成' });
    },
    cli: {
      appendMode,
      getActiveTurn: () => boundTurnId ? { sessionId: '原生会话', turnId: boundTurnId } : null,
      async append(input: SupervisorCliInput): Promise<SupervisorAppendReceipt> {
        run.appended.push(input);
        return run.receipt ?? { status: 'accepted', turnId: boundTurnId! };
      },
      result: result.promise,
      async stop() {
        run.stopCalls++;
        boundTurnId = null;
        result.resolve({ exitCode: 1, nativeSessionId: null, finalText: '' });
      },
    },
  };
  return run;
}

async function fixture(t: TestContext, appendMode: SupervisorAppendMode = 'steer') {
  const workerId = `队列测试工人 ${t.name}`;
  store.upsertWorker({
    id: workerId, engine: 'codex', name: workerId, commandPath: process.execPath,
    model: '', permission: 'read-only', maxConcurrency: 1, extraArgs: [], envVars: {}, systemPrompt: '',
  });
  const runs: ReturnType<typeof fakeRun>[] = [];
  const app = Fastify();
  await registerApplication(app, { port: 0, standaloneChat: {
    startCli: (options) => {
      const run = fakeRun(options, appendMode);
      runs.push(run);
      return run.cli;
    },
  } });
  t.after(() => app.close());

  function post(url: string, payload: object) {
    return app.inject({ method: 'POST', url, payload });
  }
  async function createSession() {
    const response = await post(sessions, { workerId });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<Session>();
  }
  async function send(session: Session, requestId: string) {
    const response = await post(`${sessions}/${session.id}/turns`, message(requestId));
    assert.equal(response.statusCode, 202, response.body);
    return response.json<Turn>();
  }
  async function snapshot(turn: Turn) {
    const response = await app.inject(`${sessions}/${turn.sessionId}`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ turns: Page<Turn> }>().turns.items.find(({ id }) => id === turn.id);
  }
  function waitCapability(turn: Turn, capability: SteerCapability) {
    return until(async () => (await snapshot(turn))?.steerCapability === capability);
  }
  return { app, post, createSession, send, snapshot, waitCapability, runs, workerId };
}

test('同一会话按入队顺序串行执行，后续轮次使用上一轮落库的原生会话', async (t) => {
  const { createSession, send, snapshot, runs, workerId } = await fixture(t);
  const session = await createSession();
  const first = await send(session, '第一条');
  await until(() => runs[0]);
  const second = await send(session, '第二条');
  const third = await send(session, '第三条');
  assert.deepEqual([second.status, third.status], ['queued', 'queued']);
  assert.equal(runs.length, 1);
  assert.equal((await snapshot(first))?.status, 'running');
  assert.equal((await send(session, '第二条')).id, second.id);

  // 排队中的同会话轮次尚未申请工人名额，已等待的外部工作先获得下一次名额。
  const external = requestWorkerSlot(workerId, () => 1);
  assert.equal(external.queued, true);
  t.after(() => { external.cancel(); });
  runs[0].complete('native-session');
  const release = await external.ready;
  try {
    assert.equal(runs.length, 1);
  } finally {
    release();
  }
  const resumed = await until(() => runs[1]);
  assert.equal(resumed.options.resumeSessionId, 'native-session');
  assert.equal(resumed.options.prompt, second.message);
  assert.equal(runs[0].stopCalls, 1);
  resumed.complete('native-session');
  const last = await until(() => runs[2]);
  assert.equal(last.options.prompt, third.message);
  assert.equal(last.options.resumeSessionId, 'native-session');
  assert.equal((await snapshot(second))?.status, 'completed');
  last.complete('native-session');
  await until(() => standaloneChatStore.getTurn(session.id, third.id)?.status === 'completed');
});

test('取消排队轮次保留当前运行，停止运行轮次后自动执行下一条', async (t) => {
  const { createSession, send, post, snapshot, runs } = await fixture(t);
  const session = await createSession();
  const first = await send(session, '当前');
  const run = await until(() => runs[0]);
  const dropped = await send(session, '等待取消');
  const next = await send(session, '继续执行');
  const cancelled = await post(`${turnUrl(dropped)}/stop`, {});
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(cancelled.json<Turn>().status, 'cancelled');
  assert.equal(cancelled.json<Turn>().startedAt, null);
  assert.equal(run.stopCalls, 0);
  assert.equal((await snapshot(first))?.status, 'running');

  const stopped = await post(`${turnUrl(first)}/stop`, {});
  assert.equal(stopped.statusCode, 200, stopped.body);
  assert.equal(stopped.json<Turn>().status, 'cancelled');
  const nextRun = await until(() => runs[1]);
  assert.equal(run.stopCalls, 1);
  assert.equal(nextRun.options.prompt, next.message);
});

test('追加文本与附件后持久化回执，同一请求在运行中及结束后均可幂等读取', async (t) => {
  const { app, createSession, send, post, snapshot, waitCapability, runs } = await fixture(t);
  const session = await createSession();
  const other = await createSession();
  const turn = await send(session, '准备追加');
  const run = await until(() => runs[0]);
  const invalid = await post(steerUrl(turn), { ...message('无内容'), message: '  ' });
  assert.equal(invalid.statusCode, 400);
  await waitCapability(turn, 'starting');
  const premature = await post(steerUrl(turn), message('补充'));
  assert.equal(premature.statusCode, 409);
  assert.equal(premature.json().code, 'TURN_NOT_READY');

  run.bind();
  await waitCapability(turn, 'ready');
  const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
  const attachment = await standaloneChatStore.uploadAttachment(session.id, Readable.from([pngHeader]), {
    filename: '补充.png', mimeType: 'image/png', contentLength: pngHeader.length,
  });
  const foreign = await standaloneChatStore.uploadAttachment(other.id, Readable.from([pngHeader]), {
    filename: '其他会话.png', mimeType: 'image/png', contentLength: pngHeader.length,
  });
  const rejectedBinding = await post(steerUrl(turn), message('补充', [attachment.id, foreign.id]));
  assert.equal(rejectedBinding.statusCode, 409);
  assert.equal(run.appended.length, 0);

  const input = message('补充', [attachment.id]);
  const response = await post(steerUrl(turn), input);
  assert.equal(response.statusCode, 200, response.body);
  const steer = response.json<TurnSteer>();
  assert.equal(steer.status, 'accepted');
  assert.equal(steer.publicError, null);
  assert.deepEqual(steer.attachments, [attachment]);
  assert.equal(steer.turnId, turn.id);
  assert.match(run.appended[0].prompt, /消息 补充/);
  assert.match(run.appended[0].prompt, /补充\.png/);
  assert.deepEqual(run.appended[0].imagePaths, [standaloneChatStore.getAttachmentFile(session.id, attachment.id)?.filePath]);
  assert.deepEqual((await post(steerUrl(turn), input)).json(), steer);
  assert.equal(run.appended.length, 1);
  assert.equal((await post(steerUrl(turn), { ...input, message: '另一条补充' })).statusCode, 409);
  assert.equal((await post(`${sessions}/${session.id}/turns`, message('复用附件', [attachment.id]))).statusCode, 409);
  assert.equal((await app.inject({ method: 'DELETE', url: `${sessions}/${session.id}/attachments/${attachment.id}` })).statusCode, 409);
  assert.equal(standaloneChatStore.cleanupExpiredDrafts(0), 1);
  assert.ok(standaloneChatStore.getAttachmentFile(session.id, attachment.id));
  assert.deepEqual((await snapshot(turn))?.steers, [steer]);
  assert.deepEqual((await snapshot(turn))?.attachments, []);

  run.complete('native-session');
  await until(async () => (await snapshot(turn))?.status === 'completed');
  assert.deepEqual((await post(steerUrl(turn), input)).json(), steer);
  const expired = await post(steerUrl(turn), message('迟到的追加'));
  assert.equal(expired.statusCode, 409);
  assert.equal(expired.json().code, 'TURN_EXPIRED');
  assert.equal(run.appended.length, 1);
  const events = standaloneChatStore.listTurnEvents(session.id, turn.id);
  assert.deepEqual(events.map(({ seq }) => seq), events.map((_, index) => index + 1));
  assert.deepEqual(events.flatMap((event) => event.kind === 'state' && event.data.steer ? [event.data.steer] : []),
    ['starting', 'ready', 'ending']);
});

test('只支持排队的工人发布 queue_only 并拒绝同轮追加', async (t) => {
  const { createSession, send, post, waitCapability, runs } = await fixture(t, 'queue_only');
  const turn = await send(await createSession(), '只排队');
  await waitCapability(turn, 'queue_only');
  const response = await post(steerUrl(turn), message('试图追加'));
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().code, 'STEER_UNSUPPORTED');
  assert.equal(runs[0].appended.length, 0);
  assert.deepEqual(standaloneChatStore.getTurn(turn.sessionId, turn.id)?.steers, []);
});

test('先等待在途追加回执，再清理 CLI 并推进后续轮次', async (t) => {
  const { createSession, send, post, waitCapability, runs } = await fixture(t);
  const session = await createSession();
  const turn = await send(session, '在途追加');
  const run = await until(() => runs[0]);
  const next = await send(session, '后续');
  run.bind();
  await waitCapability(turn, 'ready');
  const receipt = deferred<SupervisorAppendReceipt>();
  run.receipt = receipt.promise;
  const input = message('等待回执');
  const sending = post(steerUrl(turn), input);
  try {
    await until(() => run.appended.length === 1);
    const duplicate = await post(steerUrl(turn), input);
    assert.equal(duplicate.statusCode, 200);
    assert.equal(duplicate.json<TurnSteer>().status, 'sending');
    run.complete('native-session');
    await waitCapability(turn, 'ending');
    const expired = await post(steerUrl(turn), message('收尾期间的追加'));
    assert.equal(expired.statusCode, 409);
    assert.equal(expired.json().code, 'TURN_EXPIRED');
    assert.equal(run.stopCalls, 0);
    assert.equal(runs.length, 1);
  } finally {
    receipt.resolve({ status: 'rejected', reason: 'CLI 拒绝追加。' });
  }
  const settled = await sending;
  assert.equal(settled.statusCode, 409, settled.body);
  assert.equal(settled.json().code, 'STEER_REJECTED');
  assert.equal(settled.json().error, 'CLI 拒绝追加。');
  assert.equal((await post(steerUrl(turn), input)).json().status, 'rejected');
  const nextRun = await until(() => runs[1]);
  assert.equal(nextRun.options.prompt, next.message);
  assert.equal(run.appended.length, 1);
});

test('关闭聊天服务时中断运行轮次和剩余队列', async (t) => {
  const { app, createSession, send, runs } = await fixture(t);
  const session = await createSession();
  const running = await send(session, '运行中');
  await until(() => runs[0]);
  const queued = await send(session, '待运行');
  await app.close();
  assert.equal(runs.length, 1);
  for (const turn of [running, queued]) {
    assert.equal(standaloneChatStore.getTurn(session.id, turn.id)?.status, 'interrupted');
  }
});

test('迁移旧索引及附件表并保留事件约束，启动恢复将未确认追加标为未知', () => {
  const database = new DatabaseSync(':memory:');
  try {
    const chat = new StandaloneChatStore(database, root);
    database.exec('CREATE TABLE workers (id TEXT PRIMARY KEY)');
    database.prepare('INSERT INTO workers VALUES (?)').run('迁移测试工人');
    migrateStandaloneChatStore(database);
    const session = chat.createSession('迁移测试工人');
    const turn = chat.sendTurn(session.id, message('旧库轮次')).turn;
    const eventSchema = () => database.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get('standalone_chat_events');
    const before = eventSchema();
    database.exec(`
      DROP INDEX idx_standalone_chat_running;
      CREATE UNIQUE INDEX idx_standalone_chat_active ON standalone_chat_turns (session_id) WHERE finished_at IS NULL;
      DROP INDEX idx_standalone_chat_attachment_steer;
      ALTER TABLE standalone_chat_attachments DROP COLUMN steer_id;
      DROP TABLE standalone_chat_steers;
    `);
    migrateStandaloneChatStore(database);
    migrateStandaloneChatStore(database);
    assert.deepEqual(eventSchema(), before);
    assert.deepEqual(chat.getTurn(session.id, turn.id), turn);
    const indexes = database.prepare('PRAGMA index_list(standalone_chat_turns)').all();
    assert.equal(indexes.some(({ name }) => name === 'idx_standalone_chat_active'), false);
    assert.ok(indexes.some(({ name, unique, partial }) => name === 'idx_standalone_chat_running' && unique === 1 && partial === 1));

    assert.ok(chat.startTurn(session.id, turn.id, 'starting'));
    const accepted = chat.createSteer(session.id, turn.id, message('已有回执')).steer;
    chat.finishSteer(session.id, accepted.id, { status: 'accepted' });
    const pending = chat.createSteer(session.id, turn.id, message('未确认')).steer;
    const queued = chat.sendTurn(session.id, message('待执行')).turn;
    assert.equal(chat.startTurn(session.id, queued.id), null);
    assert.equal(chat.getNextQueuedTurn(session.id)?.id, queued.id);
    assert.equal(chat.hasRunningTurn(session.id), true);
    assert.equal(chat.recoverInterruptedTurns(), 2);
    assert.equal(chat.recoverInterruptedTurns(), 0);
    const saved = chat.getTurn(session.id, turn.id)!;
    assert.equal(saved.status, 'interrupted');
    assert.deepEqual(saved.steers?.map(({ id, status, publicError }) => [id, status, publicError]), [
      [accepted.id, 'accepted', null], [pending.id, 'unknown', '服务重启前未收到追加回执，送达状态未知'],
    ]);
    assert.equal(chat.getTurn(session.id, queued.id)?.status, 'interrupted');
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    database.close();
  }
});

test('会话最多保留二十条未完成轮次，输出截断后仍可写入连续的能力事件', async (t) => {
  const { createSession, send, post, runs } = await fixture(t);
  const session = await createSession();
  const turn = await send(session, '正在执行');
  const run = await until(() => runs[0]);
  for (let index = 1; index < 20; index++) await send(session, String(index));
  assert.equal((await send(session, '1')).status, 'queued');
  const response = await post(`${sessions}/${session.id}/turns`, message('超出上限'));
  assert.equal(response.statusCode, 409);
  assert.match(response.json().error, /排队消息已达上限/);

  run.options.onEvent({ type: 'assistantDelta', text: '长'.repeat(MAX_TURN_EVENT_BYTES) });
  const truncated = standaloneChatStore.getTurn(session.id, turn.id)!;
  assert.equal(truncated.truncated, true);
  const ready = standaloneChatStore.appendStateEvent(session.id, turn.id, { status: 'running', steer: 'ready' });
  assert.equal(ready?.seq, truncated.lastSeq + 1);
  assert.equal((await post(`${turnUrl(standaloneChatStore.getNextQueuedTurn(session.id)!)}/stop`, {})).statusCode, 200);
  assert.equal((await send(session, '重新排队')).status, 'queued');
});
