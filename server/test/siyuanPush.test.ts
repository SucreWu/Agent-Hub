import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { siyuanTaskInputDigest, SiyuanClient, SiyuanError } from '../src/siyuan.js';
import type { SiyuanPendingCreate, SiyuanTaskBinding, TaskRecord } from '../src/types.js';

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
  write?: '回包丢失' | '未落地' | '写入异文';
  pathOwner?: string;
  notebook?: string;
  path?: string;
  missing?: boolean;
  export?: (body: string) => string;
  createResponseLost?: boolean;
  locationDelay?: number;
  titleDelay?: number;
  staleExports?: number;
  editBeforeWrite?: '正文' | '属性';
  source?: (body: string) => string;
}

async function setup(t: TestContext, initialBody: string, options: RemoteOptions = {}) {
  let body = initialBody;
  let currentId = options.missing ? null : docId;
  let remainingLocationDelay = 0;
  let remainingTitleDelay = 0;
  let staleBody = initialBody;
  let staleExports = 0;
  let sourceReads = 0;
  const hPath = options.path ?? path;
  const actualNotebook = options.notebook ?? notebook;
  const updates: unknown[] = [];
  const creates: unknown[] = [];
  const exportedIds: string[] = [];
  const unexpected: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let data: unknown;
    switch (request.url) {
      case '/api/filetree/getIDsByHPath':
        data = input.notebook === actualNotebook && input.path === hPath && remainingTitleDelay-- <= 0
          ? [options.pathOwner ?? currentId].filter(Boolean) : [];
        break;
      case '/api/filetree/getPathByID':
        data = currentId && input.id === currentId && remainingLocationDelay-- <= 0
          ? { notebook: actualNotebook, path: '/' + currentId + '.sy' } : null;
        break;
      case '/api/export/exportMdContent': {
        exportedIds.push(input.id);
        const visible = staleExports-- > 0 ? staleBody : body;
        data = { hPath, content: options.export?.(visible) ?? exportMarkdown(visible, hPath) };
        break;
      }
      case '/api/block/getBlockKramdown':
        if (++sourceReads === 1 && options.editBeforeWrite === '正文') body += '\n\n人工并发编辑';
        data = {
          id: input.id,
          kramdown: (options.source?.(body) ?? body) +
            (sourceReads > 1 && options.editBeforeWrite === '属性' ? '\n{: custom-review="人工核对"}' : ''),
        };
        break;
      case '/api/filetree/createDocByParent':
        creates.push(input);
        currentId = input.id;
        body = input.markdown;
        remainingLocationDelay = options.locationDelay ?? 0;
        remainingTitleDelay = options.titleDelay ?? 0;
        staleExports = options.staleExports ?? 0;
        if (options.createResponseLost) {
          response.destroy();
          return;
        }
        data = { id: currentId };
        break;
      case '/api/block/updateBlock':
        updates.push(input);
        staleBody = body;
        staleExports = options.staleExports ?? 0;
        if (options.write !== '未落地') body = input.data;
        if (options.write === '写入异文') body += '\n\n其他正文';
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
    assert.deepEqual(unexpected, [], '只调用预期的思源接口');
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const client = new SiyuanClient({ siyuanUrl: baseUrl, siyuanToken: 'test-token' });
  const pending = { docId, path, markdownDigest: digest(previous), createdAt };
  const binding: SiyuanTaskBinding = {
    baseUrl, notebookId: notebook, docId: null, lastPushedDigest: null, pendingCreate: pending,
  };
  const push = (input = task, options?: { force: boolean }) =>
    client.pushTaskDoc(input, binding, () => assert.fail('重试不得重新预留文档'), options);
  return { push, updates, creates, exportedIds, binding, client, remoteBody: () => body };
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
  assert.deepEqual(remote.exportedIds, [docId, docId, docId]);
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
  assert.deepEqual(remote.exportedIds, [docId, docId, docId]);
});

test('更新返回 HTTP 成功但仍读到旧正文时报告冲突', async (t) => {
  const remote = await setup(t, previous, { write: '未落地' });
  await assert.rejects(remote.push(), isConflict);
  assert.deepEqual(remote.updates, [expectedUpdate]);
  assert.equal(remote.exportedIds.length, 6);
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

const richRequirement = [
  '### 正文标题',
  '',
  '保留 _强调_、__加粗__、snake_case、alpha beta 与 \\.，换行<br>再看 https://example.com/doc。',
  '引号 \'内容\' 与 "说明"，普通空格。',
  '',
  '***',
  '',
  '* 普通项目',
  '* [X] 已办',
  '+ [ ] 待办',
  '',
  '1) 第一项',
  '1) 第二项',
  '',
  '| 环节 | 说明 |',
  '| :----- | ------: |',
  '| 推送 | A \\| B |',
  '',
  '````ts',
  'const snake_case = "```";',
  '  A &amp; B',
  '````',
  '',
  '最后保留 `` a`b ``。',
].join('\n');

function luteExport(markdown: string): string {
  const body = markdown
    .replace('### 正文标题', '### 正文标题 ###\n{: id="heading_id" updated="20261210080000"}')
    .replace('_强调_、__加粗__', '*强调*、**加粗**')
    .replace('<br>', '<br />')
    .replace('https://example.com/doc。', '[https://example.com/doc](https://example.com/doc)。')
    .replace(`'内容' 与 "说明"，普通空格。`, '&#x27;内容&#39;&nbsp;与 &#34;说明&quot;，普通空格。')
    .replace('\\.，', '.，')
    .replace('\n***\n', '\n---\n')
    .replace('* 普通项目', '- 普通项目')
    .replace('* [X] 已办', '- [x] 已办')
    .replace('+ [ ] 待办', '- [ ] 待办')
    .replace('1) 第一项\n1) 第二项', '1. 第一项\n2. 第二项')
    .replace('| 环节 | 说明 |\n| :----- | ------: |\n| 推送 | A \\| B |', '环节|说明\n---|---\n推送|A \\| B')
    .replaceAll('````', '~~~')
    .replace('`` a`b ``', '``` a`b ```');
  return '\uFEFF\n\n---\ndate: 2026-12-10\ntitle: T-015-任务推送\nlastmod: 2026-12-10T09:00:00Z\n---\n' +
    '# T-015-任务推送 #\n' + body + '\n\n';
}

const richTask = { ...task, requirement: richRequirement };

test('多种 Lute 导出重排与短暂索引延迟可同时通过新建及待确认正文核对', async (t) => {
  const remote = await setup(t, '', {
    missing: true, locationDelay: 1, titleDelay: 1,
    export: (body) => luteExport(body).replaceAll('\n', '\r'),
  });
  const binding = { ...remote.binding, pendingCreate: null };
  let pending: SiyuanPendingCreate | undefined;
  const pushed = await remote.client.pushTaskDoc(richTask, binding, (value) => { pending = value; });
  assert.equal(remote.creates.length, 1);
  assert.equal(remote.exportedIds.length, 2);
  assert.equal(pending?.docId, pushed.docId);
  assert.equal(pending?.markdownDigest, siyuanTaskInputDigest(richTask));
  assert.match(pending?.canonicalDigest ?? '', /^[0-9a-f]{64}$/);

  const legacyPending = { ...pending!, canonicalDigest: undefined };
  const recovered = await remote.client.pushTaskDoc(richTask, { ...binding, pendingCreate: legacyPending },
    () => assert.fail('已有正文直接恢复绑定'));
  assert.deepEqual(recovered, pushed);
  assert.deepEqual(remote.updates, []);
});

test('待确认记录以规范化摘要辨认旧正文，然后向同一个文档推送新内容', async (t) => {
  let manualEdit = true;
  const remote = await setup(t, '', {
    missing: true, locationDelay: 1, createResponseLost: true,
    export: (body) => luteExport(manualEdit ? body.replace('alpha beta', 'alphabeta') : body)
      .replace('[https://example.com/doc](https://example.com/doc)', '<https://example.com/doc>'),
  });
  const binding = { ...remote.binding, pendingCreate: null };
  let pending: SiyuanPendingCreate | undefined;
  await assert.rejects(remote.client.pushTaskDoc(richTask, binding, (value) => { pending = value; }));
  assert.ok(pending);
  const newTask = { ...richTask, requirement: richRequirement.replace('alpha beta', 'alpha gamma') };
  const reserve = () => assert.fail('已有待确认文档');
  await assert.rejects(remote.client.pushTaskDoc(newTask, { ...binding, pendingCreate: pending }, reserve), isConflict);
  assert.deepEqual(remote.updates, []);

  manualEdit = false;
  const recovered = await remote.client.pushTaskDoc(newTask, { ...binding, pendingCreate: pending },
    reserve);
  assert.equal(recovered.docId, pending.docId);
  assert.equal(remote.creates.length, 1);
  assert.equal(remote.updates.length, 1);
  assert.match((remote.updates[0] as { data: string }).data, /alpha gamma/);
});

test('规范化仍区分正文空格、代码、任务状态、链接地址及人工新增标题', async (t) => {
  for (const [name, edit] of [
    ['单词间空格', (body: string) => body.replace('alpha beta', 'alphabeta')],
    ['代码内容', (body: string) => body.replace('  A &amp; B', ' A &amp; B')],
    ['标识符', (body: string) => body.replace('snake_case', 'snakecase')],
    ['任务完成状态', (body: string) => body.replace('[x] 已办', '[ ] 已办')],
    ['链接目标大小写', (body: string) => body.replace('](https://example.com/doc)', '](https://example.com/DOC)')],
    ['人工标题', (body: string) => body.replace('# T-015 任务推送', '# 人工标题\n\n# T-015 任务推送')],
  ] as const) {
    await t.test(name, async (child) => {
      const original = latest.replace(task.requirement, richRequirement);
      const remote = await setup(child, original, { export: (body) => edit(luteExport(body)) });
      await assert.rejects(remote.push(richTask), isConflict);
      assert.equal(remote.updates.length, 0);
    });
  }
});

test('导出缺少标题包装时保留人工新增的第一个标题', async (t) => {
  const remote = await setup(t, latest, { export: (body) => '# 人工新增标题\n\n' + body });
  await assert.rejects(remote.push(), isConflict);
  assert.deepEqual(remote.updates, []);
});

test('转义的文字链接与实际 Markdown 链接正文不同', async (t) => {
  const input = { ...task, requirement: '\\[说明](https://example.com/doc)' };
  const remote = await setup(t, latest.replace(task.requirement, '[说明](https://example.com/doc)'));
  const pendingCreate = { ...remote.binding.pendingCreate!, markdownDigest: siyuanTaskInputDigest(input) };
  await assert.rejects(remote.client.pushTaskDoc(input, { ...remote.binding, pendingCreate },
    () => assert.fail('不得重新预留')), { statusCode: 409, conflictType: 'bodyMismatch' });
  assert.deepEqual(remote.updates, []);
});

test('显式强制推送可覆盖旧待确认正文，仍拒绝无关同名文档', async (t) => {
  const remote = await setup(t, previous + '\n\n人工修改');
  await assert.rejects(remote.push(task, { force: false }), isConflict);
  assert.deepEqual(await remote.push(task, { force: true }), expectedResult);
  assert.deepEqual(remote.updates, [expectedUpdate]);

  const occupied = await setup(t, previous, { pathOwner: '其他文档' });
  await assert.rejects(occupied.push(task, { force: true }), isConflict);
  await assert.rejects(occupied.client.pushTaskDoc(task, { ...occupied.binding, pendingCreate: null },
    () => assert.fail('同名文档占位时不得预留'), { force: true }), isConflict);
  assert.deepEqual(occupied.updates, []);
});

test('远端文档消失后仅在显式强制且标题空闲时可用新正文重建', async (t) => {
  const remote = await setup(t, '', { missing: true });
  await assert.rejects(remote.push(), isConflict);
  let saved: SiyuanPendingCreate | undefined;
  const result = await remote.client.pushTaskDoc(task, remote.binding, (pending) => { saved = pending; }, { force: true });
  assert.deepEqual(result, expectedResult);
  assert.equal(remote.creates.length, 1);
  assert.equal(saved?.docId, docId);
  assert.equal(saved?.markdownDigest, siyuanTaskInputDigest(task));
  assert.ok(saved?.canonicalDigest);

  const occupied = await setup(t, '', { missing: true, pathOwner: '其他文档' });
  await assert.rejects(occupied.push(task, { force: true }), isConflict);
  assert.deepEqual(occupied.creates, []);
});

test('已绑定文档遇到人工修改时需显式强制，标题有其他归属时仍拦截', async (t) => {
  const remote = await setup(t, latest + '\n\n人工修改');
  const binding = {
    ...remote.binding, pendingCreate: null, docId, lastPushedDigest: expectedResult.lastPushedDigest,
    lastPushedInputDigest: siyuanTaskInputDigest(task),
  };
  const reserve = () => assert.fail('已绑定文档不得预留');
  await assert.rejects(remote.client.pushTaskDoc(task, binding, reserve), isConflict);
  assert.deepEqual(await remote.client.pushTaskDoc(task, binding, reserve, { force: true }), expectedResult);
  assert.deepEqual(remote.updates, [expectedUpdate]);

  const occupied = await setup(t, latest, { pathOwner: '其他文档' });
  await assert.rejects(occupied.client.pushTaskDoc(task, binding, reserve, { force: true }), isConflict);
  assert.deepEqual(occupied.updates, []);
});

test('写入成功但回读到另一份正文仍视为冲突', async (t) => {
  const remote = await setup(t, previous, { write: '写入异文' });
  await assert.rejects(remote.push(), isConflict);
  assert.deepEqual(remote.updates, [expectedUpdate]);
});

test('更新后读取到短暂陈旧的正文时只重试回读，写入仍执行一次', async (t) => {
  const remote = await setup(t, previous, { staleExports: 2 });
  assert.deepEqual(await remote.push(), expectedResult);
  assert.deepEqual(remote.updates, [expectedUpdate]);
  assert.equal(remote.exportedIds.length, 5);
});

test('创建后索引可见但正文仍为空时回读同一份文档', async (t) => {
  const remote = await setup(t, '', { missing: true, staleExports: 1 });
  let pending: SiyuanPendingCreate | undefined;
  const result = await remote.client.pushTaskDoc(task, { ...remote.binding, pendingCreate: null }, (value) => {
    pending = value;
  });
  assert.equal(result.docId, pending?.docId);
  assert.equal(remote.creates.length, 1);
  assert.deepEqual(remote.exportedIds, [result.docId, result.docId]);
});

test('旧版原始导出摘要可按原格式核对，随后保存新的摘要格式', async (t) => {
  const wrapped = (body: string) => '\uFEFF\n---\ndate: 2026-12-10\ntitle: 样本\nlastmod: 2026-12-10T09:00:00Z\n---\n' + body;
  const remote = await setup(t, latest, { export: wrapped });
  const binding = {
    ...remote.binding, pendingCreate: null, docId, lastPushedDigest: digest(wrapped(latest)),
    lastPushedInputDigest: siyuanTaskInputDigest(task),
  };
  const result = await remote.client.pushTaskDoc(task, binding, () => assert.fail('已绑定文档不得预留'));
  assert.equal(result.lastPushedDigest, digest(wrapped(latest).replace('lastmod: 2026-12-10T09:00:00Z\n', '')));
  assert.deepEqual(remote.updates, []);
});

test('待确认恢复保留人工属性和有序列表的起始编号', async (t) => {
  const listTask = { ...task, requirement: '3. 第一项\n4. 第二项' };
  const input = latest.replace(task.requirement, listTask.requirement);
  const cases = [
    input.replace('3. 第一项\n4. 第二项', '1. 第一项\n2. 第二项'),
    input.replace('3. 第一项', '3. 第一项\n   {: custom-review="人工核对"}'),
    input.replace('3. 第一项', '3. **第一项**{: style="color: red"}'),
  ];
  for (const body of cases) {
    const remote = await setup(t, body);
    const pendingCreate = { ...remote.binding.pendingCreate!, markdownDigest: siyuanTaskInputDigest(listTask) };
    await assert.rejects(
      remote.client.pushTaskDoc(listTask, { ...remote.binding, pendingCreate }, () => assert.fail('不得重新预留')),
      (error: unknown) => isConflict(error) && (error as SiyuanError).conflictType === 'bodyMismatch',
    );
    assert.deepEqual(remote.updates, []);
    assert.equal(remote.remoteBody(), body);
  }
});

test('普通推送通过 Kramdown 识别导出正文中省略的人工块属性', async (t) => {
  const remote = await setup(t, previous, {
    source: (body) => body + '\n**标注{: custom-review="人工核对"}**',
  });
  await assert.rejects(remote.push(), { statusCode: 409, conflictType: 'bodyMismatch' });
  assert.equal(remote.remoteBody(), previous);
  assert.deepEqual(remote.updates, []);
  assert.deepEqual(await remote.push(task, { force: true }), expectedResult);
});

test('重推前发现远端正文或源属性发生并发变更时不执行更新', async (t) => {
  for (const force of [false, true]) {
    for (const editBeforeWrite of ['正文', '属性'] as const) {
      const remote = await setup(t, previous, { editBeforeWrite });
      await assert.rejects(remote.push(task, { force }), { statusCode: 409, conflictType: 'concurrent' });
      assert.deepEqual(remote.updates, []);
      assert.equal(remote.remoteBody(), editBeforeWrite === '正文' ? previous + '\n\n人工并发编辑' : previous);
    }
  }
});

test('T-015 至 T-022 真实只读样本的脱敏回归', async (t) => {
  // 保留实测的排版重排、历史模板差异和正文冲突，替换任务正文及远端标识。
  const cases = [
    { id: 'T-015', requirement: '1. **检查 `模块` 执行结果**', export: '1. **检查** **\u200B`模块`\u200B** **执行结果**' },
    { id: 'T-016', requirement: '打开 **设置入口**。', export: '打开  **设置入口** 。' },
    { id: 'T-017', requirement: '仅核对表头\n\n| 项目 | 结果 |\n|---|---|\n| 甲 | 通过 |',
      export: '仅核对表头\n\n|项目|结果|\n| -----| -------|\n|甲|通过|' },
    { id: 'T-018', requirement: '重新检查 `命令甲`。', export: '重新检查 `命令乙`。', conflict: true },
    { id: 'T-019', requirement: '**核对 `配置`**：环境就绪\n下一项', export: '**核对** **`配置`**：环境就绪  \n下一项' },
    { id: 'T-020', requirement: '原有验收步骤', export: '原有验收步骤', report: '旧验收报告 `检查命令`', conflict: true },
    { id: 'T-021', requirement: '保留交付记录', export: '保留交付记录', report: '旧分支 `旧提交`', conflict: true },
    { id: 'T-022', requirement: '保留 `时间格式`。', export: '保留 \u200B`时间格式`\u200B。', report: '' },
  ];
  for (const sample of cases) {
    await t.test(sample.id, async (child) => {
      const originalTask = { ...task, id: sample.id, requirement: sample.requirement, summaryReport: sample.report ?? task.summaryReport };
      const currentTask = { ...originalTask, approvalSnapshot: null, summaryReport: task.summaryReport };
      const original = latest.replace(task.id, sample.id).replace(task.requirement, sample.requirement)
        .replace('\n\n## 验收报告\n\n' + task.summaryReport,
          originalTask.summaryReport ? '\n\n## 验收报告\n\n' + originalTask.summaryReport : '');
      assert.equal(digest(original), siyuanTaskInputDigest(originalTask));
      const exported = original.replace(sample.requirement, sample.export)
        .replace(/(## 验收报告\n\n[^`\n]*)(`[^`]+`)/, '$1\u200B$2\u200B');
      const target = '/' + sample.id + '-任务推送';
      const remote = await setup(child, exported, { path: target });
      const binding = { ...remote.binding, pendingCreate: { ...remote.binding.pendingCreate!, path: target, markdownDigest: digest(original) } };
      const push = () => remote.client.pushTaskDoc(currentTask, binding, () => assert.fail('已有预留文档'));
      if (sample.conflict) {
        await assert.rejects(push(), { statusCode: 409, conflictType: 'bodyMismatch' });
        assert.equal(remote.remoteBody(), exported);
        assert.equal(remote.updates.length, 0);
      } else {
        assert.equal((await push()).docId, docId);
        assert.equal(remote.updates.length, 1);
        assert.match(remote.remoteBody(), /## 历史交付/);
      }
    });
  }
});
