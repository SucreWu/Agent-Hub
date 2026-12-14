import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import type { TaskRecord, WorkerProfile } from '../src/api';

const origin = 'http://localhost/';
const browser = new Window({ url: origin });

class TestSocket {
  close() {}
}

// 先安装 DOM，再加载会探测浏览器能力的 React 渲染器。
const browserGlobals = {
  window: browser, document: browser.document, HTMLElement: browser.HTMLElement,
  Node: browser.Node, Event: browser.Event, ResizeObserver: browser.ResizeObserver,
  WebSocket: TestSocket, IS_REACT_ACT_ENVIRONMENT: true,
};
const previousGlobals = Object.getOwnPropertyDescriptors(globalThis);
Object.assign(globalThis, browserGlobals);
after(async () => {
  try {
    await browser.happyDOM.close();
  } finally {
    for (const key of Object.keys(browserGlobals)) {
      const previous = previousGlobals[key];
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

const { createRoot } = await import('react-dom/client');
// happy-dom 尚未实现 popover API，同步面板关闭逻辑仅依赖它收起弹层。
(browser.HTMLElement.prototype as unknown as { hidePopover?: () => void }).hidePopover = () => {};
const { default: App } = await import('../src/App');
const { SiyuanSync } = await import('../src/SiyuanSync');

const repoId = 'repo';
const now = '2026-12-14T00:00:00Z';
const worker: WorkerProfile = {
  id: 'codex-main', name: '开发实例', engine: 'codex', commandPath: '', model: '',
  permission: 'workspace-write', maxConcurrency: 1, envVars: {}, extraArgs: [],
  systemPrompt: '', status: 'AVAILABLE', lastError: null,
};

interface WriteRequest {
  method: string;
  path: string;
  body: unknown;
}

async function render(t: TestContext, element: React.ReactElement) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => {
    try {
      await act(() => root.unmount());
    } finally {
      container.remove();
    }
  });
  await act(() => root.render(element));
  return container;
}

function element<E extends Element = HTMLElement>(scope: ParentNode, selector: string) {
  const found = scope.querySelector<E>(selector);
  assert.ok(found, `未找到元素 ${selector}`);
  return found;
}

function findButton(scope: ParentNode, label: string) {
  return [...scope.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
}

function button(scope: ParentNode, label: string) {
  const found = findButton(scope, label);
  assert.ok(found, `未找到按钮「${label}」`);
  return found;
}

async function click(target: HTMLButtonElement) {
  await act(() => target.click());
}

function mockConfirm(t: TestContext, result: boolean) {
  const original = window.confirm;
  window.confirm = () => result;
  t.after(() => { window.confirm = original; });
}

const conflictMessage = '上次创建的思源文档正文与操作记录不一致，请先核对';

/** 渲染单个任务的思源同步面板，模拟快照读取与推送接口。 */
function mountSiyuanSync(t: TestContext, taskId: string) {
  const writes: WriteRequest[] = [];
  const replies = new Map<string, Promise<Response>>();
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input, origin);
    const method = init?.method ?? 'GET';
    if (method === 'GET' && pathname === `/api/tasks/${taskId}/siyuan/document`) return Response.json(null);
    if (method === 'POST' && pathname === `/api/tasks/${taskId}/siyuan/push`) {
      writes.push({
        method, path: pathname,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      const reply = replies.get(pathname);
      if (reply) return reply;
    }
    throw new Error(`未模拟的请求 ${method} ${pathname}`);
  });
  const defer = () => {
    let resolve!: (response: Response) => void;
    replies.set(`/api/tasks/${taskId}/siyuan/push`, new Promise<Response>((done) => { resolve = done; }));
    return async (body: unknown, status = 200) => {
      await act(async () => resolve(Response.json(body, { status })));
    };
  };
  return { writes, defer };
}

async function renderSyncPanel(t: TestContext, taskId: string) {
  const mounted = mountSiyuanSync(t, taskId);
  const container = await render(t, <SiyuanSync taskId={taskId} revision={0} batchPending={false} />);
  return { container, ...mounted };
}

test('单任务推送 409 冲突时展示强制覆盖按钮，且普通推送不带请求体', async (t) => {
  const { container, writes, defer } = await renderSyncPanel(t, 'T-01');
  const respond = defer();
  await click(button(container, '推送到思源'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body, undefined);
  await respond({ error: conflictMessage }, 409);
  assert.match(element(container, '[role="alert"]').textContent ?? '', /请先核对/);
  const force = button(container, '强制覆盖推送到思源');
  assert.equal(force.disabled, false);
});

test('单任务非冲突错误不展示强制覆盖按钮', async (t) => {
  const { container, defer } = await renderSyncPanel(t, 'T-01');
  const respond = defer();
  await click(button(container, '推送到思源'));
  await respond({ error: '思源服务不可用' }, 500);
  assert.match(element(container, '[role="alert"]').textContent ?? '', /思源服务不可用/);
  assert.equal(findButton(container, '强制覆盖推送到思源')?.textContent, undefined);
});

test('单任务取消确认时不发送强制覆盖请求', async (t) => {
  mockConfirm(t, false);
  const { container, writes, defer } = await renderSyncPanel(t, 'T-01');
  const respond = defer();
  await click(button(container, '推送到思源'));
  await respond({ error: conflictMessage }, 409);
  await click(button(container, '强制覆盖推送到思源'));
  assert.equal(writes.length, 1);
});

test('单任务确认后发送 { force: true } 并展示推送成功', async (t) => {
  mockConfirm(t, true);
  const { container, writes, defer } = await renderSyncPanel(t, 'T-01');
  const fail = defer();
  await click(button(container, '推送到思源'));
  await fail({ error: conflictMessage }, 409);
  const succeed = defer();
  await click(button(container, '强制覆盖推送到思源'));
  assert.deepEqual(writes[1], { method: 'POST', path: '/api/tasks/T-01/siyuan/push', body: { force: true } });
  await succeed({ docId: 'doc-1', path: '/任务/T-01' });
  assert.match(element(container, '[role="status"]').textContent ?? '', /已推送到思源/);
  assert.equal(findButton(container, '强制覆盖推送到思源')?.textContent, undefined);
});

test('单任务推送错误文案含「请先核对」时同样展示强制覆盖按钮', async (t) => {
  const { container, defer } = await renderSyncPanel(t, 'T-01');
  const respond = defer();
  await click(button(container, '推送到思源'));
  await respond({ error: conflictMessage }, 500);
  assert.ok(findButton(container, '强制覆盖推送到思源'));
});

function makeTask(id: string, title: string): TaskRecord {
  return {
    id, repoId, status: 'NEW', title, requirement: '验证批量同步', architectDriver: 'cli',
    proposalMarkdown: '测试方案', proposalVersion: 1, approvalComment: '',
    integrationBranch: null, mergeCommit: null, summaryReport: '',
    siyuanNotebookId: null, siyuanBaseUrl: null, updatedAt: now,
  };
}

function taskDetail(task: TaskRecord) {
  return {
    task,
    subtasks: [{
      id: `${task.id}-S1`, wave: 1, title: '实现测试功能', workerId: worker.id,
      status: task.status, ownedPaths: [], prompt: '执行测试', model: '', reasoningEffort: '',
      sessionId: null, diffText: '', lastOutput: '', errorMessage: null,
    }],
    logs: [],
  };
}

/** 挂载完整 App 并返回任务同步弹窗，模拟任务列表与批量同步接口。 */
async function mountSyncPanel(t: TestContext, tasks: TaskRecord[]) {
  const writes: WriteRequest[] = [];
  const replies = new Map<string, Promise<Response>>();
  const reads = new Map<string, unknown>([
    ['/api/repos', [{ id: repoId, name: '测试仓库' }]],
    ['/api/workers', [worker]],
    ['/api/tasks', tasks],
    ['/api/siyuan/groups', { baseUrl: '', groups: [] }],
    ['/api/cli/models', { loadedAt: now, engines: {} }],
    ['/api/cli/usage', { fetchedAt: now, items: [] }],
  ]);
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const { pathname, search } = new URL(input, origin);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      const path = pathname + search;
      writes.push({
        method, path,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      const reply = replies.get(path);
      if (reply) return reply;
    } else {
      if (reads.has(pathname)) return Response.json(reads.get(pathname));
      const task = tasks.find(({ id }) => pathname === `/api/tasks/${id}`);
      if (task) return Response.json(taskDetail(task));
      if (pathname.endsWith('/siyuan/document')) return Response.json(null);
      if (pathname === `/api/tasks/${tasks[0].id}/chat`) {
        return Response.json({ taskId: tasks[0].id, streamId: '测试对话', seq: 0, activeTurn: null, queue: [] });
      }
      if (pathname.endsWith('/attachments') || pathname.endsWith('/messages')) return Response.json([]);
    }
    throw new Error(`未模拟的请求 ${method} ${pathname}${search}`);
  });
  const batchPath = '/api/siyuan/batchSync';
  const deferBatch = () => {
    let resolve!: (response: Response) => void;
    replies.set(batchPath, new Promise<Response>((done) => { resolve = done; }));
    return async (body: unknown) => {
      await act(async () => resolve(Response.json(body)));
    };
  };
  const container = await render(t, <App />);
  await click(button(container, '任务工作台'));
  const panel = element(container, '#task-sync-panel');
  return { container, panel, writes, deferBatch };
}

const threeTasks = () => [
  makeTask('T-01', '正常任务'),
  makeTask('T-02', '冲突任务'),
  makeTask('T-03', '其他失败任务'),
];

const mixedBatchResults = [
  { taskId: 'T-01', status: 'success' },
  { taskId: 'T-02', status: 'failed', message: conflictMessage, conflict: true },
  { taskId: 'T-03', status: 'failed', message: '思源服务暂时不可用' },
];

async function runInitialBatch(panel: HTMLElement, deferBatch: () => (body: unknown) => Promise<void>) {
  const respond = deferBatch();
  await click(button(panel, '推送到思源'));
  await respond({ results: mixedBatchResults });
}

test('批量推送出现冲突失败项时展示强制覆盖按钮，确认后仅对冲突项带 force: true', async (t) => {
  mockConfirm(t, true);
  const { panel, writes, deferBatch } = await mountSyncPanel(t, threeTasks());
  await runInitialBatch(panel, deferBatch);
  assert.deepEqual(writes[0], {
    method: 'POST', path: '/api/siyuan/batchSync',
    body: { repoId, direction: 'push', taskIds: ['T-01', 'T-02', 'T-03'] },
  });
  assert.ok(findButton(panel, '重试当前命中的失败项（2）'));
  const force = button(panel, '强制覆盖推送冲突项（1）');

  const respondForce = deferBatch();
  await click(force);
  assert.deepEqual(writes[1], {
    method: 'POST', path: '/api/siyuan/batchSync',
    body: { repoId, direction: 'push', taskIds: ['T-02'], force: true },
  });
  await respondForce({ results: [{ taskId: 'T-02', status: 'success' }] });
  assert.match(element(panel, '[role="status"]').textContent ?? '', /失败 1/);
  assert.equal(findButton(panel, '强制覆盖推送冲突项（1）')?.textContent, undefined);
});

test('批量推送普通重试保留原行为且不带 force 字段', async (t) => {
  mockConfirm(t, false);
  const { panel, writes, deferBatch } = await mountSyncPanel(t, threeTasks());
  await runInitialBatch(panel, deferBatch);
  const respondRetry = deferBatch();
  await click(button(panel, '重试当前命中的失败项（2）'));
  assert.deepEqual(writes[1], {
    method: 'POST', path: '/api/siyuan/batchSync',
    body: { repoId, direction: 'push', taskIds: ['T-02', 'T-03'] },
  });
  await respondRetry({
    results: [
      { taskId: 'T-02', status: 'failed', message: conflictMessage, conflict: true },
      { taskId: 'T-03', status: 'success' },
    ],
  });
  // 普通重试后冲突项仍在，且不经过确认不应发送 force 请求。
  assert.equal(writes.length, 2);
  assert.ok(findButton(panel, '强制覆盖推送冲突项（1）'));
});

test('批量推送取消确认时不发送强制覆盖请求', async (t) => {
  mockConfirm(t, false);
  const { panel, writes, deferBatch } = await mountSyncPanel(t, threeTasks());
  await runInitialBatch(panel, deferBatch);
  await click(button(panel, '强制覆盖推送冲突项（1）'));
  assert.equal(writes.length, 1);
});
