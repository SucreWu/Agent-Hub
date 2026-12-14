import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { SiyuanClient, SiyuanError } from '../src/siyuan.js';
import type { SiyuanTaskBinding, TaskRecord } from '../src/types.js';

const docId = '20261210080000-abcdefg';
const notebook = '测试笔记本';
const path = '/T-015-任务推送';
const createdAt = '2026-12-10T08:00:00Z';
const task: TaskRecord = {
  id: 'T-015', title: '任务推送', requirement: '最新需求', proposalMarkdown: '最新方案',
  summaryReport: '最新验收报告', repoId: 'agent-hub', architectDriver: 'codex', status: 'DONE',
  proposalVersion: 2, approvalComment: '', integrationBranch: null, mergeCommit: null,
  conflictInfo: null, siyuanNotebookId: notebook, siyuanBaseUrl: null, createdAt, updatedAt: createdAt,
};
const previous = '# T-015 任务推送\n\n## 需求\n\n原始需求';
const latest = '# T-015 任务推送\n\n## 需求\n\n最新需求\n\n## 方案\n\n最新方案\n\n## 验收报告\n\n最新验收报告';

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function exportMarkdown(body: string, hPath: string, withLastmod = true): string {
  const title = hPath.slice(1);
  const header = ['---', 'title: ' + title];
  if (withLastmod) header.push('lastmod: 2026-12-10T09:00:00Z');
  return [...header, '---', '', '# ' + title, '', body, '', ''].join('\n').replaceAll('\n', '\r\n');
}

interface RemoteOptions {
  write?: '回包丢失' | '未落地';
  pathOwner?: string;
  notebook?: string;
  path?: string;
}

async function setup(t: TestContext, initialBody: string, options: RemoteOptions = {}) {
  let body = initialBody;
  const hPath = options.path ?? path;
  const actualNotebook = options.notebook ?? notebook;
  const updates: unknown[] = [];
  const exportedIds: string[] = [];
  const unexpected: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let data: unknown;
    switch (request.url) {
      case '/api/filetree/getIDsByHPath':
        data = input.notebook === actualNotebook && input.path === hPath ? [options.pathOwner ?? docId] : [];
        break;
      case '/api/filetree/getPathByID':
        data = input.id === docId ? { notebook: actualNotebook, path: '/' + docId + '.sy' } : null;
        break;
      case '/api/export/exportMdContent':
        exportedIds.push(input.id);
        data = { hPath, content: exportMarkdown(body, hPath) };
        break;
      case '/api/block/updateBlock':
        updates.push(input);
        if (options.write !== '未落地') body = input.data;
        if (options.write === '回包丢失') {
          response.destroy();
          return;
        }
        data = null;
        break;
      default:
        unexpected.push(String(request.url));
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ code: 0, data }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.deepEqual(unexpected, [], '重试时只能查询目标和正文，或更新已预留的文档');
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const client = new SiyuanClient({ siyuanUrl: baseUrl, siyuanToken: 'test-token' });
  const pending = { docId, path, markdownDigest: digest(previous), createdAt };
  const binding: SiyuanTaskBinding = {
    baseUrl, notebookId: notebook, docId: null, lastPushedDigest: null, pendingCreate: pending,
  };
  const push = (input = task) => client.pushTaskDoc(input, binding, () => assert.fail('重试不得重新预留文档'));
  return { push, updates, exportedIds };
}

const expectedResult = { docId, path, lastPushedDigest: digest(exportMarkdown(latest, path, false)) };
const expectedUpdate = { id: docId, dataType: 'markdown', data: latest };
const isConflict = (error: unknown) => error instanceof SiyuanError && error.statusCode === 409;

test('暂停报告同步为执行状态，历史完成记录标注缺少新版证据', async (t) => {
  const pending = await setup(t, previous);
  await pending.push({ ...task, status: 'PAUSED_ATTENTION', summaryReport: '审查未通过（REJECT）' });
  const blocked = (pending.updates[0] as { data: string }).data;
  assert.match(blocked, /执行状态（PAUSED_ATTENTION）[\s\S]*REJECT/);
  assert.doesNotMatch(blocked, /## 验收报告/);
  const legacy = await setup(t, previous);
  await legacy.push({ ...task, approvalSnapshot: null });
  assert.match((legacy.updates[0] as { data: string }).data, /历史交付[\s\S]*缺少新版验收证据[\s\S]*最新验收报告/);
});

test('待确认正文仍为旧版本时向预留文档写入一次完整的最新正文', async (t) => {
  const remote = await setup(t, previous);
  assert.deepEqual(await remote.push(), expectedResult);
  assert.deepEqual(remote.updates, [expectedUpdate]);
  assert.deepEqual(remote.exportedIds, [docId, docId]);
});

test('待确认正文已经是最新版本时直接返回导出摘要', async (t) => {
  const remote = await setup(t, latest);
  assert.deepEqual(await remote.push(), expectedResult);
  assert.deepEqual(remote.updates, []);
  assert.deepEqual(remote.exportedIds, [docId]);
});

test('第三方编辑的正文触发冲突并保留远端修改', async (t) => {
  const remote = await setup(t, previous + '\n\n人工补充的内容');
  await assert.rejects(remote.push(), isConflict);
  assert.deepEqual(remote.updates, []);
  assert.deepEqual(remote.exportedIds, [docId]);
});

test('更新已经落地但连接中断时按回读的正文返回成功', async (t) => {
  const remote = await setup(t, previous, { write: '回包丢失' });
  assert.deepEqual(await remote.push(), expectedResult);
  assert.deepEqual(remote.updates, [expectedUpdate]);
  assert.deepEqual(remote.exportedIds, [docId, docId]);
});

test('更新返回 HTTP 成功但仍读到旧正文时报告冲突', async (t) => {
  const remote = await setup(t, previous, { write: '未落地' });
  await assert.rejects(remote.push(), isConflict);
  assert.deepEqual(remote.updates, [expectedUpdate]);
  assert.deepEqual(remote.exportedIds, [docId, docId]);
});

test('目标路径被其他文档占用时拒绝推送', async (t) => {
  const remote = await setup(t, latest, { pathOwner: '20261210080000-xxxxxxx' });
  await assert.rejects(remote.push(), isConflict);
  assert.deepEqual(remote.updates, []);
});

test('本次任务改名后不能用待确认记录的旧路径认领文档', async (t) => {
  const remote = await setup(t, previous);
  await assert.rejects(remote.push({ ...task, title: '修改后的标题' }), isConflict);
  assert.deepEqual(remote.updates, []);
});

test('预留文档移到其他笔记本后拒绝推送', async (t) => {
  const remote = await setup(t, latest, { notebook: '其他笔记本' });
  await assert.rejects(remote.push(), isConflict);
  assert.deepEqual(remote.updates, []);
});

test('预留文档移到其他路径后拒绝推送', async (t) => {
  const remote = await setup(t, latest, { path: '/归档/T-015-任务推送' });
  await assert.rejects(remote.push(), isConflict);
  assert.deepEqual(remote.updates, []);
});

test('思源 Lute 导出插入零宽空格、HTML 实体与排版空行时仍可确认写入成功', async (t) => {
  const richTask: TaskRecord = {
    ...task,
    requirement: '- **需求 A & B**：更新 `server/src/siyuan.ts`\n| 环节 | 说明 |\n| --- | --- |\n| 推送 | 回读校验 |',
    proposalMarkdown: '## 1. 目标\n支持规范化比对',
    summaryReport: '',
  };
  let saved = '';
  let createdId = '';
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let data: unknown;
    switch (request.url) {
      case '/api/filetree/getIDsByHPath':
        data = createdId ? [createdId] : [];
        break;
      case '/api/filetree/getPathByID':
        data = createdId && input.id === createdId ? { notebook, path: '/' + createdId + '.sy' } : null;
        break;
      case '/api/filetree/createDocByParent':
        createdId = input.id;
        saved = input.markdown;
        data = { id: input.id };
        break;
      case '/api/export/exportMdContent': {
        // 模拟真实思源 Lute 导出重写：插零宽空格、粗体后空格、&amp;、压缩表格、标题后补空行
        const luteRewritten = saved
          .replace('**需求 A & B**：', '**需求 A &amp; B** ：')
          .replace('`server/src/siyuan.ts`', '\u200B`server/src/siyuan.ts`\u200B')
          .replace('| 环节 | 说明 |\n| --- | --- |\n| 推送 | 回读校验 |', '|环节|说明|\n|---|---|\n|推送|回读校验|')
          .replace('## 1. 目标\n支持规范化比对', '## 1. 目标\n\n支持规范化比对');
        data = { hPath: path, content: exportMarkdown(luteRewritten, path) };
        break;
      }
      default:
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ code: 0, data }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const client = new SiyuanClient({ siyuanUrl: baseUrl, siyuanToken: 'test-token' });
  const binding: SiyuanTaskBinding = {
    baseUrl, notebookId: notebook, docId: null, lastPushedDigest: null, pendingCreate: null,
  };
  const result = await client.pushTaskDoc(richTask, binding, () => {});
  assert.equal(result.path, path);
  assert.ok(result.lastPushedDigest);
});
