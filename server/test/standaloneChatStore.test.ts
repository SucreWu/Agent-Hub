import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable } from 'node:stream';
import { after, test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SendTurnInput } from '../src/standaloneChat/contracts.js';

const defaultDir = await mkdtemp(path.join(os.tmpdir(), 'hub-standalone-default-'));
const previous = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = defaultDir;
const { db, migrateStandaloneChatStore, store } = await import('../src/db.js');
const { MAX_ATTACHMENT_SIZE } = await import('../src/attachments.js');
const { MAX_TURN_EVENTS, MAX_TURN_EVENT_BYTES, MAX_FINAL_TEXT_BYTES, StandaloneChatStore } =
  await import('../src/standaloneChat/store.js');

after(async () => {
  db.close();
  if (previous === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = previous;
  await rm(defaultDir, { recursive: true, force: true });
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hub-standalone-chat-'));
  const dbPath = path.join(root, 'chat.db');
  const database = new DatabaseSync(dbPath);
  t.after(async () => {
    database.close();
    await rm(root, { recursive: true, force: true });
  });
  database.exec(`
    CREATE TABLE workers (id TEXT PRIMARY KEY);
    INSERT INTO workers VALUES ('worker-1');
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT);
    INSERT INTO tasks VALUES ('T-1', '旧任务');
  `);
  migrateStandaloneChatStore(database);
  const chat = new StandaloneChatStore(database, root);
  return { root, dbPath, database, chat };
}

const input = (requestId: string, attachmentIds: string[] = []): SendTurnInput => ({
  requestId, message: '测试正文', attachmentIds,
});
const meta = { filename: '资料.txt', mimeType: 'TEXT/PLAIN', contentLength: 3 };

function upload(chat: InstanceType<typeof StandaloneChatStore>, sessionId: string, filename = meta.filename) {
  return chat.uploadAttachment(sessionId, Readable.from([Buffer.from('abc')]), { ...meta, filename });
}

test('旧库迁移可重复执行，保留原记录并建立可独立使用的索引', async (t) => {
  const { database, chat } = await fixture(t);
  assert.throws(() => chat.createSession('不存在'), { statusCode: 404 });
  const session = chat.createSession('worker-1');
  const { turn } = chat.sendTurn(session.id, input('请求'));
  database.exec('DELETE FROM tasks');
  database.prepare('INSERT INTO tasks VALUES (?, ?)').run('T-1', '旧任务');
  migrateStandaloneChatStore(database);
  migrateStandaloneChatStore(database);
  assert.equal(database.prepare('SELECT title FROM tasks').get()?.title, '旧任务');
  assert.deepEqual(chat.getTurn(session.id, turn.id), turn);
  assert.deepEqual(chat.listTurnEvents(session.id, turn.id).map((event) => event.kind), ['state']);
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(database.prepare('PRAGMA index_list(standalone_chat_turns)').all()
    .some((index) => index.name === 'idx_standalone_chat_active' && index.unique === 1 && index.partial === 1));
  const usage = store.recordCliUsage({ source: 'standalone_chat', engine: 'codex', workerId: 'codex-main', outputTokens: 3 });
  assert.deepEqual([usage.source, usage.taskId, usage.subtaskId], ['standalone_chat', null, null]);
});

test('失败发送回滚轮次和部分附件绑定，同一请求可重试且内容变更冲突', async (t) => {
  const { database, chat } = await fixture(t);
  const session = chat.createSession('worker-1');
  const first = await upload(chat, session.id, '先选.txt');
  const second = await upload(chat, session.id, '再选.txt');
  const requested = { ...input('同一编号', [second.id, first.id]), message: '  ', model: 'model-a',
    reasoningEffort: 'high' as const, kimiLocalTrustConfirmed: false };
  assert.throws(() => chat.sendTurn(session.id, { ...requested, attachmentIds: [first.id, '不存在'] }), { statusCode: 409 });
  assert.deepEqual(chat.listTurns(session.id).items, []);
  assert.equal(chat.getAttachment(session.id, first.id)?.turnId, null);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM standalone_chat_events').get()?.n, 0);

  const { turn, created } = chat.sendTurn(session.id, requested);
  assert.equal(created, true);
  assert.equal(turn.message, '  ');
  assert.deepEqual(turn.attachments.map((attachment) => attachment.id), requested.attachmentIds);
  assert.ok(turn.attachments.every((attachment) => attachment.turnId === turn.id));
  assert.equal(turn.attachments[0].mimeType, 'text/plain');
  assert.doesNotMatch(JSON.stringify(turn), /filePath|requestHash|nativeSessionId/);
  assert.deepEqual(chat.sendTurn(session.id, requested), { turn, created: false });
  for (const changed of [
    { ...requested, message: '' },
    { ...requested, model: 'model-b' },
    { ...requested, reasoningEffort: 'low' as const },
    { ...requested, kimiLocalTrustConfirmed: true },
    { ...requested, attachmentIds: [...requested.attachmentIds].reverse() },
  ]) {
    assert.throws(() => chat.sendTurn(session.id, changed), { statusCode: 409, message: /不同的聊天内容/ });
  }
  assert.throws(() => chat.sendTurn(session.id, input('另一请求')), { statusCode: 409, message: /活动轮次/ });
  assert.equal(chat.startTurn(session.id, turn.id)?.seq, 2);
  assert.throws(() => chat.sendTurn(session.id, input('另一请求')), { statusCode: 409, message: /活动轮次/ });
  const other = chat.createSession('worker-1');
  assert.equal(chat.sendTurn(other.id, input(requested.requestId)).created, true);
  chat.finishTurn(session.id, turn.id, { status: 'completed', finalText: '完成' });
  assert.equal(chat.sendTurn(session.id, requested).turn.status, 'completed');
  assert.throws(() => chat.sendTurn(session.id, input('重用已发送', [first.id])), { statusCode: 409 });
  assert.equal(chat.sendTurn(session.id, input('另一请求')).created, true);
});

test('会话和轮次按插入顺序稳定翻页，原生会话编号仅能由服务端单独读取', async (t) => {
  const { chat } = await fixture(t);
  const first = chat.createSession('worker-1');
  const second = chat.createSession('worker-1');
  const sessions = chat.listSessions({ limit: 1 });
  assert.deepEqual(sessions, { items: [second], nextCursor: second.id });
  chat.createSession('worker-1');
  assert.deepEqual(chat.listSessions({ before: sessions.nextCursor!, limit: 1 }), { items: [first], nextCursor: null });
  assert.throws(() => chat.listSessions({ before: '无效' }), { statusCode: 400 });

  const older = chat.sendTurn(first.id, input('较早')).turn;
  assert.equal(chat.setNativeSessionId(first.id, older.id, '原生执行编号'), false);
  chat.startTurn(first.id, older.id);
  assert.equal(chat.setNativeSessionId(first.id, older.id, '原生执行编号'), true);
  const finalText = '完整\u0000回答';
  assert.equal(chat.finishTurn(first.id, older.id, { status: 'completed', finalText })?.data.finalText, finalText);
  assert.equal(chat.getTurn(first.id, older.id)?.finalText, finalText);
  assert.equal(chat.setNativeSessionId(first.id, older.id, '旧轮次迟到更新'), false);
  const message = '前段\u0000后段';
  const newer = chat.sendTurn(first.id, { ...input('较新'), message }).turn;
  assert.equal(newer.message, message);
  const turns = chat.listTurns(first.id, { limit: 1 });
  assert.deepEqual(turns, { items: [newer], nextCursor: newer.id });
  chat.finishTurn(first.id, newer.id, { status: 'cancelled' });
  chat.sendTurn(first.id, input('最新'));
  const olderPage = chat.listTurns(first.id, { before: turns.nextCursor!, limit: 1 });
  assert.deepEqual(olderPage, { items: [chat.getTurn(first.id, older.id)], nextCursor: null });
  assert.equal(chat.getNativeSessionId(first.id), '原生执行编号');
  assert.equal(chat.getNativeSessionId(second.id), null);
  assert.doesNotMatch(JSON.stringify([chat.getSession(first.id), chat.listSessions(), olderPage]), /原生执行编号|nativeSessionId/);
  assert.throws(() => chat.listTurns(second.id, { before: newer.id }), { statusCode: 400 });
});

test('事件按轮递增，终态和 done 一起提交，重启中断恢复可重复执行', async (t) => {
  const { root, dbPath, database, chat } = await fixture(t);
  const running = chat.createSession('worker-1');
  const queued = chat.createSession('worker-1');
  const first = chat.sendTurn(running.id, input('运行')).turn;
  const second = chat.sendTurn(queued.id, input('等待')).turn;
  assert.equal(chat.startTurn(running.id, first.id)?.seq, 2);
  assert.equal(chat.startTurn(running.id, first.id), null);
  assert.equal(chat.appendTurnEvent(running.id, first.id, { kind: 'assistantDelta', data: { text: '片段' } })?.seq, 3);
  assert.equal(chat.appendTurnEvent(running.id, first.id, { kind: 'progress', data: { message: '生成中' } })?.seq, 4);
  assert.deepEqual(chat.listTurnEvents(running.id, first.id, 2, 1), [
    { seq: 3, sessionId: running.id, turnId: first.id, kind: 'assistantDelta', data: { text: '片段' } },
  ]);
  assert.equal(chat.listTurnEvents(queued.id, second.id, 2).length, 0);
  assert.throws(() => chat.listTurnEvents(queued.id, first.id, 0), { statusCode: 404 });

  database.exec(`
    CREATE TRIGGER block_done BEFORE INSERT ON standalone_chat_events
    WHEN NEW.kind = 'done' BEGIN SELECT RAISE(ABORT, '模拟终态写入失败'); END;
  `);
  assert.throws(() => chat.finishTurn(running.id, first.id, { status: 'completed', finalText: '未提交' }), /模拟终态写入失败/);
  assert.deepEqual([chat.getTurn(running.id, first.id)?.status, chat.getTurn(running.id, first.id)?.lastSeq], ['running', 4]);
  assert.equal(chat.listTurnEvents(running.id, first.id, 4).length, 0);
  database.exec('DROP TRIGGER block_done');

  const reopened = new DatabaseSync(dbPath);
  try {
    const recovery = new StandaloneChatStore(reopened, root);
    assert.equal(recovery.recoverInterruptedTurns(), 2);
    assert.equal(recovery.recoverInterruptedTurns(), 0);
    for (const [turn, seq] of [[first, 5], [second, 2]] as const) {
      const snapshot = recovery.getTurn(turn.sessionId, turn.id)!;
      assert.equal(snapshot.status, 'interrupted');
      assert.match(snapshot.publicError ?? '', /服务重启/);
      assert.equal(snapshot.lastSeq, seq);
      assert.deepEqual(recovery.listTurnEvents(turn.sessionId, turn.id, seq - 1), [{
        seq, sessionId: turn.sessionId, turnId: turn.id, kind: 'done',
        data: { status: 'interrupted', finalText: null, publicError: snapshot.publicError, truncated: false },
      }]);
      assert.equal(recovery.finishTurn(turn.sessionId, turn.id, { status: 'cancelled' }), null);
      assert.equal(recovery.appendTurnEvent(turn.sessionId, turn.id, { kind: 'assistantDelta', data: { text: '迟到' } }), null);
    }
    const next = recovery.sendTurn(running.id, input('恢复后')).turn;
    assert.equal(next.lastSeq, 1);
    const done = recovery.finishTurn(running.id, next.id, { status: 'failed' });
    assert.match(done?.data.publicError ?? '', /聊天执行失败/);
  } finally {
    reopened.close();
  }
});

test('增量字节数、事件数量和最终文本各有上限，截断后仍可读到 done', async (t) => {
  const { chat } = await fixture(t);
  const { id: sessionId } = chat.createSession('worker-1');
  const { id: turnId } = chat.sendTurn(sessionId, input('字节数')).turn;
  chat.startTurn(sessionId, turnId);
  assert.equal(chat.appendTurnEvent(sessionId, turnId, {
    kind: 'assistantDelta', data: { text: '汉'.repeat(MAX_TURN_EVENT_BYTES) },
  })?.kind, 'diagnostic');
  assert.equal(chat.appendTurnEvent(sessionId, turnId, { kind: 'diagnostic', data: { message: '超限后' } }), null);
  const done = chat.finishTurn(sessionId, turnId, { status: 'completed', finalText: '🙂'.repeat(MAX_FINAL_TEXT_BYTES) })!;
  assert.equal(done.seq, 4);
  assert.equal(done.data.truncated, true);
  assert.equal(Buffer.byteLength(done.data.finalText!), MAX_FINAL_TEXT_BYTES);
  assert.doesNotMatch(done.data.finalText!, /�/);
  assert.deepEqual(chat.listTurnEvents(sessionId, turnId, 2).map((event) => event.kind), ['diagnostic', 'done']);
  assert.equal(chat.getTurn(sessionId, turnId)?.truncated, true);

  const next = chat.sendTurn(sessionId, input('数量')).turn;
  chat.startTurn(sessionId, next.id);
  for (let seq = 3; seq <= MAX_TURN_EVENTS - 2; seq++) {
    assert.equal(chat.appendTurnEvent(sessionId, next.id, { kind: 'progress', data: { message: '进度' } })?.seq, seq);
  }
  const marker = chat.appendTurnEvent(sessionId, next.id, { kind: 'progress', data: { message: '超限' } });
  assert.equal(marker?.kind, 'diagnostic');
  assert.ok(marker?.kind === 'diagnostic' && marker.data.truncated);
  assert.equal(chat.finishTurn(sessionId, next.id, { status: 'cancelled' })?.seq, MAX_TURN_EVENTS);
});

test('附件只在所属会话可用，上传完整前不可发送，草稿清理保留历史', async (t) => {
  const { database, chat } = await fixture(t);
  const own = chat.createSession('worker-1');
  const other = chat.createSession('worker-1');
  const stream = new PassThrough();
  const uploading = chat.uploadAttachment(own.id, stream, meta);
  const id = String(database.prepare('SELECT id FROM standalone_chat_attachments').get()?.id);
  assert.equal(chat.getAttachment(own.id, id), null);
  assert.throws(() => chat.sendTurn(own.id, input('未完成', [id])), { statusCode: 409 });
  stream.end('abc');
  const sent = await uploading;
  const draft = await upload(chat, own.id);
  const deleted = await upload(chat, own.id);
  assert.equal(chat.getAttachment(other.id, sent.id), null);
  assert.equal(chat.getAttachmentFile(other.id, sent.id), null);
  assert.equal(chat.deleteDraftAttachment(other.id, sent.id), false);
  assert.throws(() => chat.sendTurn(other.id, input('跨会话', [sent.id])), { statusCode: 409 });

  const sentPath = chat.getAttachmentFile(own.id, sent.id)!.filePath;
  const draftPath = chat.getAttachmentFile(own.id, draft.id)!.filePath;
  const deletedPath = chat.getAttachmentFile(own.id, deleted.id)!.filePath;
  assert.equal(chat.deleteDraftAttachment(own.id, deleted.id), true);
  await assert.rejects(stat(deletedPath), { code: 'ENOENT' });
  chat.sendTurn(own.id, input('已发送', [sent.id]));
  assert.equal(chat.deleteDraftAttachment(own.id, sent.id), false);
  database.prepare('UPDATE standalone_chat_attachments SET created_at = ?').run('2000-01-01T00:00:00.000Z');
  chat.finishTurn(own.id, chat.listTurns(own.id).items[0].id, { status: 'cancelled' });
  assert.throws(() => chat.sendTurn(own.id, input('已过期', [draft.id])), { statusCode: 409 });
  assert.equal(chat.cleanupExpiredDrafts(), 1);
  assert.equal(chat.cleanupExpiredDrafts(), 0);
  assert.equal(chat.getAttachment(own.id, draft.id), null);
  await assert.rejects(stat(draftPath), { code: 'ENOENT' });
  assert.equal(await readFile(sentPath, 'utf8'), 'abc');
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM standalone_chat_attachments').get()?.n, 1);
});

test('无效文件名、错误长度、超限和中断均清理独立附件', async (t) => {
  const { database, root, chat } = await fixture(t);
  const { id } = chat.createSession('worker-1');
  await assert.rejects(upload(chat, id, '../无效.txt'), { statusCode: 400 });
  await assert.rejects(upload(chat, id, 'LPT¹.txt'), { statusCode: 400 });
  await assert.rejects(chat.uploadAttachment(id, Readable.from([Buffer.from('abc')]), { ...meta, contentLength: -1 }),
    { statusCode: 400 });
  await assert.rejects(chat.uploadAttachment(id, Readable.from([Buffer.from('abc')]), { ...meta, contentLength: 2 }),
    { statusCode: 400 });
  await assert.rejects(chat.uploadAttachment(id, Readable.from([]), { ...meta, contentLength: MAX_ATTACHMENT_SIZE + 1 }),
    { statusCode: 413 });

  const chunk = Buffer.alloc(1024 * 1024);
  const large = Readable.from((function* () {
    for (let size = 0; size <= MAX_ATTACHMENT_SIZE; size += chunk.length) yield chunk;
  })());
  await assert.rejects(chat.uploadAttachment(id, large, { ...meta, contentLength: undefined }), { statusCode: 413 });

  const controller = new AbortController();
  const aborted = chat.uploadAttachment(id, new PassThrough(), meta, controller.signal);
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM standalone_chat_attachments').get()?.n, 0);
  assert.deepEqual(await readdir(path.join(root, 'standalone-chat-attachments', id)), []);
});

test('会话目录链接不能引导上传、发送、读取或清理到外部位置', async (t) => {
  const { root, chat } = await fixture(t);
  const { id } = chat.createSession('worker-1');
  const attachment = await upload(chat, id);
  const file = chat.getAttachmentFile(id, attachment.id)!.filePath;
  const directory = path.dirname(file);
  const outside = path.join(root, '其他目录');
  await rename(directory, outside);
  await symlink(outside, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(chat.getAttachmentFile(id, attachment.id), null);
  assert.throws(() => chat.sendTurn(id, input('链接', [attachment.id])), { statusCode: 409 });
  await assert.rejects(upload(chat, id), { statusCode: 409 });
  assert.equal(chat.cleanupExpiredDrafts(0), 1);
  assert.equal(await readFile(path.join(outside, path.basename(file)), 'utf8'), 'abc');
  assert.deepEqual(await readdir(outside), [path.basename(file)]);
});

test('文件真实长度须与草稿记录一致，清理叶子链接只移除链接本身', async (t) => {
  const { root, chat } = await fixture(t);
  const { id } = chat.createSession('worker-1');
  const attachment = await upload(chat, id);
  const file = chat.getAttachmentFile(id, attachment.id)!.filePath;
  await writeFile(file, '更长');
  assert.equal(chat.getAttachmentFile(id, attachment.id), null);
  assert.throws(() => chat.sendTurn(id, input('长度异常', [attachment.id])), { statusCode: 409 });
  assert.equal(chat.deleteDraftAttachment(id, attachment.id), true);

  const linked = await upload(chat, id);
  const linkedPath = chat.getAttachmentFile(id, linked.id)!.filePath;
  const outside = path.join(root, '外部目录');
  await mkdir(outside);
  await writeFile(path.join(outside, '保留.txt'), '保留');
  await rm(linkedPath);
  await symlink(outside, linkedPath, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(chat.getAttachmentFile(id, linked.id), null);
  assert.throws(() => chat.sendTurn(id, input('叶子链接', [linked.id])), { statusCode: 409 });
  assert.equal(chat.deleteDraftAttachment(id, linked.id), true);
  assert.equal(await readFile(path.join(outside, '保留.txt'), 'utf8'), '保留');
  await assert.rejects(stat(linkedPath), { code: 'ENOENT' });
});
