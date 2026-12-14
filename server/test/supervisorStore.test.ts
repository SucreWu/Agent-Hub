import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable } from 'node:stream';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import type { EnqueueMessageInput } from '../src/types.js';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-hub-supervisor-'));
const previousDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = dataDir;

const legacy = new DatabaseSync(path.join(dataDir, 'agent-hub.db'), { enableForeignKeyConstraints: false });
legacy.exec(`
  CREATE TABLE task_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, subtask_id TEXT,
    worker_id TEXT, mode TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
  );
`);
legacy.prepare('INSERT INTO task_messages (task_id, mode, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
  .run('T-001', 'diagnose', 'assistant', '迁移前回复', '2026-01-01T00:00:00.000Z');
legacy.close();

const { db, store, migrateSupervisorStore } = await import('../src/db.js');
store.upsertWorker(codexTestWorker('codex-reviewer', 'read-only'));
const {
  MAX_ATTACHMENT_SIZE,
  ATTACHMENT_SIZE_ERROR,
  cleanupChatAttachments,
  deleteChatDraft,
  getAttachmentContext,
  getChatAttachmentMetadata,
  saveAttachmentStream,
  saveChatAttachmentStream,
  saveTempAttachmentStream,
} = await import('../src/attachments.js');

after(async () => {
  db.close();
  if (previousDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = previousDataDir;
  await rm(dataDir, { recursive: true, force: true });
});

const chatDir = path.join(dataDir, 'chat-attachments');
const uploadMeta = { filename: '现场.log', mimeType: 'text/plain' };

function newTask() {
  return store.createTask({ repoId: 'repo-agent-hub', title: '监工存储测试', requirement: '测试要求' });
}

function enqueue(requestId: string, attachmentIds?: string[]): EnqueueMessageInput {
  return {
    requestId,
    subtaskId: null,
    workerId: 'codex-reviewer',
    mode: 'diagnose',
    content: '请分析现场记录',
    deliveryMode: 'queue',
    attachmentIds,
  };
}

function binaryStream(size: number): Readable {
  const chunk = Buffer.alloc(1024 * 1024, 7);
  return Readable.from((function* () {
    for (let remaining = size; remaining > 0; remaining -= chunk.length) {
      yield chunk.subarray(0, Math.min(remaining, chunk.length));
    }
  })());
}

function chatUpload(taskId: string) {
  return saveChatAttachmentStream(taskId, Readable.from([Buffer.from('现场记录')]), uploadMeta);
}

function chatRows(taskId: string) {
  return db.prepare('SELECT id FROM chat_attachments WHERE task_id = ?').all(taskId);
}

async function waitForPartialFile(before: string[]): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const files = await readdir(chatDir);
    for (const name of files.filter((entry) => !before.includes(entry))) {
      const candidate = path.join(chatDir, name);
      if ((await stat(candidate)).size > 0) return candidate;
    }
    await delay(5);
  }
  throw new Error('未观察到流式写入的部分文件');
}

test('旧库迁移可重跑并保留历史消息和原有消息写入', () => {
  const task = newTask();
  assert.equal(task.id, 'T-001');
  migrateSupervisorStore();
  migrateSupervisorStore();
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(store.listMessages(task.id), [{
    id: 1,
    taskId: task.id,
    subtaskId: null,
    workerId: null,
    mode: 'diagnose',
    role: 'assistant',
    content: '迁移前回复',
    createdAt: '2026-01-01T00:00:00.000Z',
  }]);
  const legacyMessage = store.appendMessage(task.id, {
    subtaskId: null, workerId: null, mode: 'diagnose', role: 'user', content: '旧入口写入',
  });
  assert.deepEqual(store.listMessages(task.id).at(-1), legacyMessage);
});

test('保留需求附件 64 MiB 限额，聊天附件有无声明长度均可超过限额', async () => {
  const task = newTask();
  const exact = await saveAttachmentStream(task.id, binaryStream(MAX_ATTACHMENT_SIZE), {
    ...uploadMeta, filename: '需求.bin', mimeType: 'application/octet-stream', contentLength: MAX_ATTACHMENT_SIZE,
  });
  assert.equal(exact.size, MAX_ATTACHMENT_SIZE);
  const larger = MAX_ATTACHMENT_SIZE + 1;
  const sizeError = { statusCode: 413, message: ATTACHMENT_SIZE_ERROR };
  await assert.rejects(saveAttachmentStream(task.id, binaryStream(larger), { ...uploadMeta, contentLength: larger }), sizeError);
  await assert.rejects(saveAttachmentStream(task.id, binaryStream(larger), uploadMeta), sizeError);
  await assert.rejects(saveTempAttachmentStream(binaryStream(larger), uploadMeta), sizeError);
  assert.deepEqual(await readdir(path.dirname(exact.filePath)), [path.basename(exact.filePath)]);

  const chat = await saveChatAttachmentStream(task.id, binaryStream(larger), uploadMeta);
  const chatFile = store.getChatAttachment(task.id, chat.id)!;
  assert.equal(chat.size, larger);
  assert.equal((await stat(chatFile.filePath)).size, larger);
  assert.equal(chatFile.filePath, path.join(chatDir, `${chat.id}.log`));
  assert.deepEqual(getChatAttachmentMetadata(task.id, chat.id), chat);
  assert.equal(Object.hasOwn(chat, 'filePath'), false);
  assert.deepEqual(store.listAttachments(task.id), [exact]);
  assert.equal(store.getAttachment(chat.id), null);
  const { prompt } = await getAttachmentContext(task.id);
  assert.match(prompt, /需求\.bin/);
  assert.match(prompt, /AGENT_HUB_DATA_DIR/);
  assert.ok(prompt.includes(JSON.stringify(path.relative(dataDir, exact.filePath).split(path.sep).join('/'))));
  assert.ok(!prompt.includes(JSON.stringify(exact.filePath)));
  assert.doesNotMatch(prompt, /现场\.log/);
  assert.equal(deleteChatDraft(task.id, chat.id), true);

  const sizedChat = await saveChatAttachmentStream(task.id, binaryStream(larger), { ...uploadMeta, contentLength: larger });
  assert.equal(sizedChat.size, larger);
  assert.equal((await stat(store.getChatAttachment(task.id, sizedChat.id)!.filePath)).size, larger);
  assert.equal(deleteChatDraft(task.id, sizedChat.id), true);
});

test('断流、长度不匹配、磁盘和写库失败都会清理上传', async () => {
  const task = newTask();
  const before = await readdir(chatDir);
  const earlySource = new PassThrough();
  const earlyStop = assert.rejects(saveChatAttachmentStream(task.id, earlySource, uploadMeta), /模拟提前断开/);
  earlySource.destroy(new Error('模拟提前断开'));
  await earlyStop;
  assert.deepEqual(chatRows(task.id), []);

  const source = new PassThrough();
  const stopped = assert.rejects(saveChatAttachmentStream(task.id, source, uploadMeta), /模拟客户端断开/);
  source.write(Buffer.from('只收到一部分'));
  const partialPath = await waitForPartialFile(before);
  assert.equal(cleanupChatAttachments(0), 0);
  assert.equal(getChatAttachmentMetadata(task.id, path.basename(partialPath, '.log')), null);
  source.destroy(new Error('模拟客户端断开'));
  await stopped;
  await assert.rejects(stat(partialPath), { code: 'ENOENT' });

  await assert.rejects(saveChatAttachmentStream(task.id, binaryStream(2), { ...uploadMeta, contentLength: 3 }), {
    statusCode: 400, message: '聊天附件上传未完整接收',
  });
  await assert.rejects(saveChatAttachmentStream(task.id, binaryStream(1), { ...uploadMeta, filename: '..\\现场.log' }), {
    statusCode: 400, message: '附件文件名无效',
  });
  assert.deepEqual(await readdir(chatDir), before);

  assert.deepEqual(before, []);
  await rm(chatDir, { recursive: true });
  await writeFile(chatDir, '模拟目录被文件占用');
  try {
    await assert.rejects(chatUpload(task.id), { code: 'EEXIST' });
    assert.deepEqual(chatRows(task.id), []);
  } finally {
    await rm(chatDir);
  }

  db.exec(`
    CREATE TRIGGER reject_chat_publish BEFORE UPDATE OF size ON chat_attachments
    BEGIN SELECT RAISE(ABORT, '模拟附件写库失败'); END;
  `);
  try {
    await assert.rejects(chatUpload(task.id), /模拟附件写库失败/);
    assert.deepEqual(await readdir(chatDir), []);
    assert.deepEqual(chatRows(task.id), []);
  } finally {
    db.exec('DROP TRIGGER reject_chat_publish');
  }
});

test('任务删除中止上传并清除草稿、已绑定文件、消息和服务端会话', async () => {
  const task = newTask();
  const bound = await chatUpload(task.id);
  const draft = await chatUpload(task.id);
  store.enqueueUserMessage(task.id, enqueue('删除任务', [bound.id]));
  store.upsertSupervisorCliSession(task.id, 'codex-reviewer', null, '服务端私有会话');

  const before = await readdir(chatDir);
  const source = new PassThrough();
  const stopped = assert.rejects(saveChatAttachmentStream(task.id, source, uploadMeta), {
    statusCode: 404, message: '上传期间任务已删除',
  });
  source.write(Buffer.from('任务删除前收到的数据'));
  await waitForPartialFile(before);
  assert.equal(store.deleteTask(task.id), true);
  const replacement = newTask();
  assert.notEqual(replacement.id, task.id);
  assert.deepEqual(store.listMessages(replacement.id), []);
  await stopped;

  assert.equal(source.destroyed, true);
  assert.deepEqual(await readdir(chatDir), []);
  assert.deepEqual(chatRows(task.id), []);
  assert.deepEqual(store.listMessages(task.id), []);
  assert.equal(getChatAttachmentMetadata(task.id, draft.id), null);
  assert.equal(store.getSupervisorCliSession(task.id, 'codex-reviewer', null), null);
});

test('删除任务时清理服务中断留下的未完成附件', async () => {
  const task = newTask();
  const attachmentId = randomUUID();
  const filePath = path.join(chatDir, `${attachmentId}.log`);
  db.prepare(`
    INSERT INTO chat_attachments (id, task_id, filename, mime_type, file_path, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(attachmentId, task.id, uploadMeta.filename, uploadMeta.mimeType, filePath, new Date().toISOString());
  await mkdir(chatDir, { recursive: true });
  await writeFile(filePath, '服务中断前写入的数据');

  assert.equal(store.deleteTask(task.id), true);
  assert.deepEqual(chatRows(task.id), []);
  await assert.rejects(stat(filePath), { code: 'ENOENT' });
});

test('校验同任务归属，绑定顺序稳定且消息和附件一起回滚', async () => {
  const task = newTask();
  const other = newTask();
  const second = await chatUpload(task.id);
  const first = await chatUpload(task.id);
  const foreign = await chatUpload(other.id);
  assert.equal(getChatAttachmentMetadata(task.id, foreign.id), null);
  assert.equal(deleteChatDraft(task.id, foreign.id), false);
  assert.throws(() => store.enqueueUserMessage(task.id, enqueue('同任务', [first.id, foreign.id])), { statusCode: 409 });
  assert.equal(store.getMessageByRequestId(task.id, '同任务'), null);

  const input = enqueue('同任务', [first.id, second.id, first.id]);
  const { message, created } = store.enqueueUserMessage(task.id, input);
  assert.equal(created, true);
  assert.deepEqual(message.attachments, [first, second]);
  assert.equal(JSON.stringify(store.listMessages(task.id)).includes('filePath'), false);
  assert.deepEqual(store.enqueueUserMessage(task.id, { ...input, content: '重试内容', attachmentIds: [foreign.id] }), {
    message, created: false,
  });
  assert.equal(store.enqueueUserMessage(other.id, enqueue('同任务', [foreign.id])).created, true);
  assert.throws(() => store.enqueueUserMessage(task.id, enqueue('重复使用', [first.id])), { statusCode: 409 });
  assert.equal(deleteChatDraft(task.id, first.id), false);
  assert.equal(cleanupChatAttachments(0), 0);
  for (const attachment of [first, second, foreign]) {
    const record = store.getChatAttachment(attachment.taskId, attachment.id)!;
    assert.equal((await stat(record.filePath)).size, attachment.size);
  }

  const expired = await chatUpload(task.id);
  const filePath = store.getChatAttachment(task.id, expired.id)!.filePath;
  assert.equal(cleanupChatAttachments(0), 1);
  await assert.rejects(stat(filePath), { code: 'ENOENT' });
  assert.throws(() => store.enqueueUserMessage(task.id, enqueue('过期附件', [expired.id])), { statusCode: 409 });
  assert.equal(store.getMessageByRequestId(task.id, '过期附件'), null);
});

test('任务内按 FIFO 领取并用版本保存不可覆盖的轮次终态', () => {
  const task = newTask();
  const other = newTask();
  const first = store.enqueueUserMessage(task.id, enqueue('先到')).message;
  const second = store.enqueueUserMessage(task.id, { ...enqueue('后到'), deliveryMode: 'interrupt' }).message;
  const separate = store.enqueueUserMessage(other.id, enqueue('另一任务')).message;
  assert.ok(first.turnId && second.turnId && first.turnId !== second.turnId);
  assert.equal(first.deliveryVersion, 1);
  assert.equal(first.deliveryStatus, 'queued');
  const running = store.claimNextMessage(task.id)!;
  assert.equal(running.id, first.id);
  assert.equal(running.deliveryVersion, 2);
  assert.equal(running.deliveryStatus, 'running');
  assert.equal(store.claimNextMessage(task.id), null);
  assert.equal(store.claimNextMessage(other.id)?.id, separate.id);
  assert.equal(store.finishTurn(task.id, first.turnId, { expectedVersion: 1, status: 'completed' }), null);

  const finish = { expectedVersion: 2, status: 'completed', content: '监工答复' } as const;
  db.exec(`
    CREATE TRIGGER reject_turn_reply BEFORE INSERT ON task_messages
    WHEN new.request_id IS NULL
    BEGIN SELECT RAISE(ABORT, '模拟答复写入失败'); END;
  `);
  try {
    assert.throws(() => store.finishTurn(task.id, first.turnId!, finish), /模拟答复写入失败/);
    assert.equal(store.getTurn(task.id, first.turnId)?.userMessage.deliveryStatus, 'running');
  } finally {
    db.exec('DROP TRIGGER reject_turn_reply');
  }

  const saved = store.finishTurn(task.id, first.turnId, finish)!;
  assert.equal(saved.userMessage.deliveryStatus, 'completed');
  assert.equal(saved.userMessage.deliveryVersion, 3);
  assert.equal(saved.assistantMessage?.turnId, first.turnId);
  assert.equal(saved.assistantMessage?.content, finish.content);
  assert.equal(saved.assistantMessage?.requestId, undefined);
  assert.deepEqual(store.finishTurn(task.id, first.turnId, { ...finish, content: '重复完成' }), saved);
  assert.equal(store.finishTurn(task.id, first.turnId, { expectedVersion: 3, status: 'failed' }), null);
  assert.equal(store.finishTurn(other.id, first.turnId, finish), null);
  assert.equal(store.listMessages(task.id).filter((entry) => entry.role === 'assistant').length, 1);
  assert.equal(store.claimNextMessage(task.id)?.id, second.id);
  assert.equal(store.getTurn(task.id, second.turnId)?.userMessage.deliveryMode, 'interrupt');
  const cancelled = store.enqueueUserMessage(task.id, enqueue('待取消')).message;
  assert.equal(store.finishTurn(task.id, cancelled.turnId!, { expectedVersion: 1, status: 'cancelled' })
    ?.userMessage.deliveryStatus, 'cancelled');
  assert.equal(store.finishTurn(task.id, second.turnId, { expectedVersion: 2, status: 'interrupted' })
    ?.userMessage.deliveryStatus, 'interrupted');
  assert.equal(store.claimNextMessage(task.id), null);
});

test('CLI 标识按任务、工人和子任务隔离且不进入公开历史与旧会话', () => {
  const task = newTask();
  const other = newTask();
  const [first, second] = store.replaceSubtasks(task.id, [
    { title: '子任务甲', prompt: '检查甲', workerId: 'codex-reviewer' },
    { title: '子任务乙', prompt: '检查乙', workerId: 'codex-reviewer' },
  ]);
  const worker = 'codex-reviewer';
  const anotherWorker = 'codex-main';
  const sessions = [
    [task.id, worker, null, '任务会话'],
    [task.id, worker, first.id, '子任务甲会话'],
    [task.id, worker, second.id, '子任务乙会话'],
    [task.id, anotherWorker, first.id, '另一工人会话'],
    [other.id, worker, null, '另一任务会话'],
  ] as const;
  for (const [taskId, workerId, subtaskId, sessionId] of sessions) {
    store.upsertSupervisorCliSession(taskId, workerId, subtaskId, sessionId);
  }
  for (const [taskId, workerId, subtaskId, sessionId] of sessions) {
    assert.equal(store.getSupervisorCliSession(taskId, workerId, subtaskId), sessionId);
  }
  assert.throws(() => store.upsertSupervisorCliSession(other.id, worker, first.id, '跨任务'), { statusCode: 404 });
  assert.equal(store.getSupervisorCliSession(other.id, worker, first.id), null);
  store.upsertSupervisorCliSession(task.id, worker, null, '更新任务会话');
  assert.equal(store.getSupervisorCliSession(task.id, worker, null), '更新任务会话');
  store.deleteSupervisorCliSession(task.id, worker, first.id);
  assert.equal(store.getSupervisorCliSession(task.id, worker, first.id), null);
  assert.equal(store.getSupervisorCliSession(task.id, anotherWorker, first.id), '另一工人会话');
  store.enqueueUserMessage(task.id, enqueue('查看历史'));
  assert.doesNotMatch(JSON.stringify(store.listMessages(task.id)), /sessionId|更新任务会话/);
  assert.deepEqual(store.listChatSessions(task.id), []);
  store.resetTaskProposal(task.id);
  assert.equal(store.getSupervisorCliSession(task.id, worker, second.id), null);
  assert.equal(store.getSupervisorCliSession(task.id, worker, null), '更新任务会话');
});

async function submitConcurrently(taskId: string, input: EnqueueMessageInput, runCleanup: boolean) {
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { tsImport } = require('tsx/esm/api');
    tsImport(workerData.url, workerData.url).then(({ db, store }) => {
      parentPort.postMessage({ ready: true });
      parentPort.once('message', () => {
        try {
          parentPort.postMessage(store.enqueueUserMessage(workerData.taskId, workerData.input));
        } catch (error) {
          parentPort.postMessage({ statusCode: error.statusCode, error: error.message });
        } finally {
          db.close();
          parentPort.close();
        }
      });
    });
  `;
  type Result = ReturnType<typeof store.enqueueUserMessage> | { statusCode: number; error: string };
  const workers = Array.from({ length: 2 }, () => {
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { url: new URL('../src/db.ts', import.meta.url).href, taskId, input },
    });
    const ready = new Promise<void>((resolve, reject) => {
      worker.once('message', (message) => {
        if (message.ready) resolve();
        else reject(new Error('并发测试线程初始化失败'));
      });
      worker.once('error', reject);
    });
    const result = new Promise<Result>((resolve, reject) => {
      worker.on('message', (message) => { if (!message.ready) resolve(message); });
      worker.once('error', reject);
      worker.once('exit', (code) => { if (code) reject(new Error(`并发测试线程退出码 ${code}`)); });
    });
    return { worker, ready, result };
  });
  const results = Promise.all(workers.map(({ result }) => result));
  void results.catch(() => {});
  try {
    await Promise.all(workers.map(({ ready }) => ready));
    for (const { worker } of workers) worker.postMessage('提交');
    await new Promise<void>((resolve) => setImmediate(resolve));
    const expired = runCleanup ? cleanupChatAttachments(0) : 0;
    return { expired, replies: await results };
  } finally {
    await Promise.all(workers.map(({ worker }) => worker.terminate()));
  }
}

test('不同数据库连接并发提交同一请求并竞争过期清理', { timeout: 15_000 }, async () => {
  for (const runCleanup of [false, true]) {
    const task = newTask();
    const attachment = await chatUpload(task.id);
    const filePath = store.getChatAttachment(task.id, attachment.id)!.filePath;
    const { expired, replies } = await submitConcurrently(task.id, enqueue('并发请求', [attachment.id]), runCleanup);
    if (expired) {
      assert.equal(expired, 1);
      assert.deepEqual(replies.map((entry) => 'statusCode' in entry ? entry.statusCode : null), [409, 409]);
      assert.deepEqual(store.listMessages(task.id), []);
      await assert.rejects(stat(filePath), { code: 'ENOENT' });
    } else {
      const [message] = store.listMessages(task.id);
      assert.ok(message);
      assert.deepEqual(message.attachments, [attachment]);
      assert.equal(replies.filter((entry) => 'created' in entry && entry.created).length, 1);
      assert.equal(replies.filter((entry) => 'created' in entry && entry.message.id === message.id).length, 2);
      assert.equal((await stat(filePath)).size, attachment.size);
    }
  }
});
