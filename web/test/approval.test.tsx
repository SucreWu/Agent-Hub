import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import type { TaskMessage, TaskRecord } from '../src/api';

const browser = new Window({ url: 'http://localhost/' });

class TestSocket {
  static current: TestSocket;
  onmessage?: (event: { data: string }) => void;

  constructor() {
    TestSocket.current = this;
  }

  close() {}
}

// React 在首次加载时检查 DOM 能力，先准备浏览器环境再载入渲染器。
Object.assign(globalThis, {
  window: browser,
  document: browser.document,
  HTMLElement: browser.HTMLElement,
  Node: browser.Node,
  Event: browser.Event,
  ResizeObserver: browser.ResizeObserver,
  WebSocket: TestSocket,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
const { default: App } = await import('../src/App');
after(() => browser.happyDOM.close());

function makeTask(id: string, proposalVersion: number): TaskRecord {
  return {
    id, repoId: 'repo', title: `任务${id}`, requirement: '需求', architectDriver: 'codex',
    status: 'PENDING_APPROVAL', proposalMarkdown: `方案${id}`, proposalVersion,
    approvalComment: '', integrationBranch: null, mergeCommit: null, summaryReport: '',
    siyuanNotebookId: null, siyuanBaseUrl: null, updatedAt: '2026-01-01T00:00:00Z',
  };
}

function detail(task: TaskRecord) {
  return {
    task,
    subtasks: [{
      id: `${task.id}-S1`, wave: 1, title: '实现', prompt: '修改源码', ownedPaths: ['src'],
      workerId: 'coder', status: 'PENDING', sessionId: null, diffText: '', lastOutput: '', errorMessage: null,
    }],
    logs: [],
  };
}

class TestApi {
  tasks = [makeTask('A', 2), makeTask('B', 8)];
  history: TaskMessage[] = [];
  writes: { path: string; method: string; body: unknown }[] = [];
  writeHeaders: Headers[] = [];
  reads: string[] = [];
  delayed = new Map<string, Promise<Response>>();

  delay(path: string) {
    let finish!: (reply: Response) => void;
    this.delayed.set(path, new Promise<Response>((resolve) => { finish = resolve; }));
    return (body: unknown, status = 200) => finish(Response.json(body, { status }));
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost/').pathname;
    const method = init?.method ?? 'GET';
    if (method === 'GET') this.reads.push(path);
    else {
      this.writes.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      this.writeHeaders.push(new Headers(init?.headers));
    }
    const delayed = this.delayed.get(path);
    if (delayed) {
      this.delayed.delete(path);
      return delayed;
    }
    if (method !== 'GET') return Response.json({ ok: true });
    if (path === '/api/repos') return Response.json([{ id: 'repo', name: '测试仓库' }]);
    if (path === '/api/workers') return Response.json(['coder', 'backup'].map((id) => ({
      id, name: id, status: 'AVAILABLE', engine: 'codex', permission: 'workspace-write', maxConcurrency: 1,
    })));
    if (path === '/api/overview') return Response.json({ workers: [], tasks: [] });
    if (path === '/api/siyuan/groups') return Response.json({ baseUrl: '', groups: [] });
    if (path === '/api/tasks') return Response.json(this.tasks);
    const task = this.tasks.find(({ id }) => path === `/api/tasks/${id}`);
    if (task) return Response.json(detail(task));
    if (path.endsWith('/messages')) return Response.json(this.history.filter(({ taskId }) => path === `/api/tasks/${taskId}/messages`));
    if (path.endsWith('/chat')) return Response.json({
      taskId: path.split('/')[3], streamId: '对话', seq: 0, activeTurn: null, queue: [],
    });
    if (path.endsWith('/siyuan/document')) return Response.json(null);
    if (/\/(attachments|chat-sessions|logs)$/.test(path)) return Response.json([]);
    throw new Error(`未模拟的页面请求 ${method} ${path}`);
  };
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((item) => item.textContent?.includes(label));
  assert.ok(found, `未找到按钮「${label}」`);
  return found;
}

function opinion() {
  const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="审批意见"]');
  assert.ok(box, '未找到当前任务的审批面板');
  return box;
}

async function click(label: string, scope?: ParentNode) {
  await act(() => button(label, scope).click());
}

async function enterOpinion(text: string) {
  const box = opinion();
  await act(() => {
    // 用原生 setter 模拟用户输入，让 React 的受控输入监听收到值变化。
    const setValue = Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!;
    setValue.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function taskUpdated(taskId: string) {
  await act(() => TestSocket.current.onmessage!({
    data: JSON.stringify({ type: 'task_updated', payload: { taskId } }),
  }));
}

async function workbench(t: TestContext, api = new TestApi()) {
  t.mock.method(globalThis, 'fetch', api.fetch);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  await act(() => root.render(<App />));
  await click('任务工作台');
  assert.equal(document.querySelector('#work-title')?.textContent, 'A · 任务A');
  return api;
}

test('切换任务及同任务换版时审批意见独立，分别按所见版本批准和打回', async (t) => {
  const api = await workbench(t);
  await enterOpinion('A 的意见');
  await click('任务B');
  assert.equal(opinion().value, '');
  await enterOpinion('B 旧版的意见');
  api.tasks[1].proposalVersion++;
  await taskUpdated('B');
  assert.equal(opinion().value, '');

  await enterOpinion('B 新版需要补充');
  await click('打回修改');
  await click('任务A');
  assert.equal(opinion().value, '');
  await enterOpinion('A 通过');
  await click('批准方案');
  assert.deepEqual(api.writes, [
    { method: 'POST', path: '/api/tasks/B/reject', body: { proposalVersion: 9, comment: 'B 新版需要补充' } },
    { method: 'POST', path: '/api/tasks/A/approve', body: { proposalVersion: 2, comment: 'A 通过' } },
  ]);
  assert.equal(button('实时日志').getAttribute('aria-pressed'), 'true');
});

for (const status of [200, 409]) {
  test(`批准仅提交一次，A 的迟到响应（${status}）不影响 B 的输入、页签及详情`, async (t) => {
    const api = await workbench(t);
    const finish = api.delay('/api/tasks/A/approve');
    await enterOpinion('A 批准');
    const approve = button('批准方案');
    const reject = button('打回修改');
    await act(() => {
      approve.click();
      approve.click();
      reject.click();
    });
    assert.deepEqual(api.writes, [
      { method: 'POST', path: '/api/tasks/A/approve', body: { proposalVersion: 2, comment: 'A 批准' } },
    ]);
    await click('任务B');
    await enterOpinion('B 自己的意见');
    await click('Diff 与验收');
    const readsBefore = api.reads.length;
    await act(() => finish({ ok: status === 200 }, status));
    assert.equal(opinion().value, 'B 自己的意见');
    assert.equal(button('Diff 与验收').getAttribute('aria-pressed'), 'true');
    assert.equal(document.querySelector('#work-title')?.textContent, 'B · 任务B');
    assert.ok(!api.reads.slice(readsBefore).includes('/api/tasks/A'), '已离开的任务不应重新请求详情');
    assert.doesNotMatch(document.body.textContent!, /重新确认/);
  });
}

test('详情刷新途中切换任务，迟到的 A 详情不能替换 B 面板', async (t) => {
  const api = await workbench(t);
  const finish = api.delay('/api/tasks/A');
  await taskUpdated('A');
  await click('任务B');
  await enterOpinion('保留 B 的输入');
  await act(() => finish(detail(api.tasks[0])));
  assert.equal(document.querySelector('#work-title')?.textContent, 'B · 任务B');
  assert.equal(opinion().value, '保留 B 的输入');
});

test('同一任务已切到新版时，旧版迟到的 409 刷新详情并保留新版意见和页签', async (t) => {
  const api = await workbench(t);
  const finish = api.delay('/api/tasks/A/approve');
  await enterOpinion('旧版意见');
  await click('批准方案');
  api.tasks[0].proposalVersion++;
  await taskUpdated('A');
  assert.equal(opinion().value, '');
  await enterOpinion('新版意见');
  await click('Diff 与验收');
  const readCount = api.reads.filter((path) => path === '/api/tasks/A').length;

  await act(() => finish({ error: 'Conflict' }, 409));
  assert.ok(api.reads.filter((path) => path === '/api/tasks/A').length > readCount);
  assert.match(document.body.textContent!, /重新确认/);
  assert.equal(opinion().value, '新版意见');
  assert.equal(button('Diff 与验收').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(api.writes, [
    { method: 'POST', path: '/api/tasks/A/approve', body: { proposalVersion: 2, comment: '旧版意见' } },
  ]);
});

test('409 显示中文提示并重读当前详情，新版需要用户再次确认', async (t) => {
  const api = await workbench(t);
  await enterOpinion('针对旧稿');
  const finishDetail = api.delay('/api/tasks/A');
  api.tasks[0] = { ...api.tasks[0], proposalVersion: 3, title: '列表中的新版任务A' };
  await taskUpdated('A');
  assert.equal(button('列表中的新版任务A').getAttribute('aria-current'), 'true');
  assert.match(document.body.textContent!, /技术方案 \(v2\)/);

  const finish = api.delay('/api/tasks/A/reject');
  await click('打回修改');
  assert.deepEqual(api.writes, [
    { method: 'POST', path: '/api/tasks/A/reject', body: { proposalVersion: 2, comment: '针对旧稿' } },
  ]);
  const readCount = api.reads.filter((path) => path === '/api/tasks/A').length;
  await act(() => finish({ error: 'Conflict' }, 409));
  // 在途的详情读取不再被中止，409 触发的重读排队到它结束之后补读，以最新结果为准。
  await act(() => finishDetail(detail(api.tasks[0])));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.ok(api.reads.filter((path) => path === '/api/tasks/A').length > readCount);
  assert.match(document.body.textContent!, /技术方案 \(v3\)/);
  assert.match(document.body.textContent!, /重新确认/);
  assert.equal(opinion().value, '');
  assert.equal(api.writes.length, 1);
  await enterOpinion('新版已补充');
  await click('批准方案');
  assert.deepEqual(api.writes[1], {
    method: 'POST', path: '/api/tasks/A/approve', body: { proposalVersion: 3, comment: '新版已补充' },
  });
});

test('DAG 待审改派使用当前所见版本，冲突后刷新', async (t) => {
  const api = await workbench(t);
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="子任务 A-S1 的执行实例"]');
  assert.ok(select);
  const finish = api.delay('/api/subtasks/A-S1');
  await act(() => {
    select.value = 'backup';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert.deepEqual(api.writes, [
    { method: 'PATCH', path: '/api/subtasks/A-S1', body: { workerId: 'backup', proposalVersion: 2 } },
  ]);
  api.tasks[0].proposalVersion++;
  await act(() => finish({ error: 'Conflict' }, 409));
  assert.match(document.body.textContent!, /技术方案 \(v3\)/);
  assert.match(document.body.textContent!, /重新确认/);
  assert.equal(api.writes.length, 1);
});

test('监工确认结构化动作及围栏动作时提交完整清单，旧版纯正文方案保留阅读和补单提示', async (t) => {
  const api = new TestApi();
  const subtasks = [
    { title: '第一步', prompt: '修改页面', wave: 1, workerId: 'coder', ownedPaths: ['src/a', 'web/a'], maxRetries: 0 },
    { title: '第二步', prompt: '验收页面', wave: 2, workerId: 'backup', ownedPaths: ['test/a'], maxRetries: 3 },
  ];
  const action = { type: 'update_proposal', proposalMarkdown: '新方案全文', subtasks };
  const fenced = { ...action, proposalMarkdown: '围栏方案', subtasks: subtasks.slice(1) };
  const legacy = { type: 'update_proposal', proposalMarkdown: '旧版方案正文' };
  const base = {
    taskId: 'A', role: 'assistant', mode: 'diagnose', workerId: 'coder', subtaskId: null,
    createdAt: '2026-01-01T00:00:00Z',
  } as const;
  api.history = [
    { ...base, id: 1, content: '结构化建议', action },
    { ...base, id: 2, content: ['围栏建议', '```hub-action', JSON.stringify(fenced), '```'].join('\n'),
      action: { type: fenced.type, proposalMarkdown: fenced.proposalMarkdown } },
    { ...base, id: 3, content: '历史建议', action: legacy },
  ];
  await workbench(t, api);
  await click('监工对话');
  const [structuredCard, fencedCard, legacyCard] = document.querySelectorAll('article.chat-message');
  assert.match(legacyCard.textContent!, /旧版方案正文/);
  assert.match(legacyCard.textContent!, /补.{0,12}清单/);
  assert.ok(![...legacyCard.querySelectorAll('button')].some((item) => !item.disabled));
  await click('确认下发执行', structuredCard);
  await click('确认下发执行', fencedCard);
  assert.deepEqual(api.writes, [
    { method: 'POST', path: '/api/tasks/A/actions', body: action },
    { method: 'POST', path: '/api/tasks/A/actions', body: fenced },
  ]);
});

test('连续双击打回修改只发出一次带 Idempotency-Key 的请求', async (t) => {
  const api = await workbench(t);
  await enterOpinion('前后端拆分一下子任务');
  const finish = api.delay('/api/tasks/A/reject');
  const rejectBtn = button('打回修改');
  await act(() => {
    rejectBtn.click();
    rejectBtn.click();
  });
  assert.equal(api.writes.length, 1);
  assert.deepEqual(api.writes[0], {
    method: 'POST',
    path: '/api/tasks/A/reject',
    body: { proposalVersion: 2, comment: '前后端拆分一下子任务' },
  });
  assert.ok(api.writeHeaders[0].get('Idempotency-Key'), '打回请求应携带 Idempotency-Key');
  assert.equal(rejectBtn.disabled, true);
  api.tasks[0].status = 'PLANNING';
  await act(() => finish(api.tasks[0]));
});
