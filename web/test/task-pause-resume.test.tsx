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
const { default: App } = await import('../src/App');
const { MissionBoard } = await import('../src/MissionBoard');

const repoId = 'repo';
const now = '2026-12-10T00:00:00Z';
const worker: WorkerProfile = {
  id: 'codex-main', name: '开发实例', engine: 'codex', commandPath: '', model: '',
  permission: 'workspace-write', maxConcurrency: 1, envVars: {}, extraArgs: [],
  systemPrompt: '', status: 'AVAILABLE', lastError: null,
};

function makeTask(id: string, status: string, title: string): TaskRecord {
  return {
    id, repoId, status, title, requirement: '验证任务操作', architectDriver: 'cli',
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
      status: task.status === 'PAUSED_ATTENTION' ? 'FAILED' : task.status,
      ownedPaths: [], prompt: '执行测试', model: '', reasoningEffort: '',
      sessionId: null, diffText: '', lastOutput: '', errorMessage: null,
    }],
    logs: [],
  };
}

interface WriteRequest {
  method: string;
  path: string;
  body: unknown;
  headers: Headers;
}

function mockApi(t: TestContext, tasks: TaskRecord[]) {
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
        method, path, headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      const reply = replies.get(path);
      if (reply) return reply;
    } else {
      if (reads.has(pathname)) return Response.json(reads.get(pathname));
      if (pathname === '/api/overview') {
        return Response.json({ workers: [worker], tasks: tasks.map((task) => ({ ...task, subtasks: [] })) });
      }
      const task = tasks.find(({ id }) => pathname === `/api/tasks/${id}`);
      if (task) return Response.json(taskDetail(task));
      const chatTask = tasks.find(({ id }) => pathname === `/api/tasks/${id}/chat`);
      if (chatTask) {
        return Response.json({ taskId: chatTask.id, streamId: '测试对话', seq: 0, activeTurn: null, queue: [] });
      }
      if (pathname.endsWith('/siyuan/document')) return Response.json(null);
      if (pathname.endsWith('/attachments') || pathname.endsWith('/messages')) return Response.json([]);
    }
    throw new Error(`未模拟的请求 ${method} ${pathname}${search}`);
  });

  return {
    writes,
    defer(path: string) {
      let resolve!: (response: Response) => void;
      replies.set(path, new Promise<Response>((done) => { resolve = done; }));
      return async (body: unknown, status = 200) => {
        await act(async () => resolve(Response.json(body, { status })));
      };
    },
  };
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

function assertPosts(writes: WriteRequest[], paths: string[]) {
  assert.deepEqual(writes.map(({ method, path, body }) => ({ method, path, body })),
    paths.map((path) => ({ method: 'POST', path, body: {} })));
  for (const { headers, path } of writes) {
    assert.ok(headers.get('Idempotency-Key')?.trim(), `${path} 应携带 Idempotency-Key`);
    assert.equal(headers.get('Content-Type'), 'application/json');
  }
}

async function mountWorkbench(t: TestContext, task: TaskRecord) {
  const api = mockApi(t, [task]);
  const container = await render(t, <App />);
  await click(button(container, '任务工作台'));
  const detail = element(container, '[aria-labelledby="work-title"]');
  assert.equal(element(detail, '#work-title').textContent, `${task.id} · ${task.title}`);
  const controls = element(container, '[aria-label="审批与监工对话"]');
  return { detail, controls, api };
}

function assertNoDiagnostics(controls: HTMLElement) {
  assert.equal(controls.querySelector('.diagnostic-box')?.textContent, undefined);
  assert.equal(findButton(controls, '查看报错日志')?.textContent, undefined);
  assert.equal(findButton(controls, '↻ 恢复执行')?.textContent, undefined);
}

for (const status of ['RUNNING', 'VERIFYING']) {
  test(`工作台 ${status} 可暂停，连续操作只提交一次，失败后提示错误并解锁`, async (t) => {
    const { detail, controls, api } = await mountWorkbench(t, makeTask('T-01', status, '可暂停任务'));
    assertNoDiagnostics(controls);
    assert.equal(controls.querySelector('.pause-box')?.textContent, undefined);
    assert.equal(findButton(controls, '继续执行')?.textContent, undefined);

    const path = '/api/tasks/T-01/pause';
    const respond = api.defer(path);
    const pause = button(controls, '暂停执行');
    const quickPause = button(detail, '暂停');
    assert.equal(pause.disabled, false);
    await act(() => {
      pause.click();
      pause.click();
      quickPause.click();
    });
    assertPosts(api.writes, [path]);
    for (const pendingButton of [pause, quickPause]) {
      assert.equal(pendingButton.textContent?.trim(), '正在暂停…');
      assert.equal(pendingButton.disabled, true);
    }
    assert.equal(controls.querySelector('[role="alert"]')?.textContent, undefined);

    await respond({ message: '当前执行实例未响应，暂停失败' }, 409);
    assert.equal(element(controls, '[role="alert"]').textContent, '当前执行实例未响应，暂停失败');
    assert.equal(button(controls, '暂停执行').disabled, false);
  });
}

test('工作台手动暂停提示支持调整子任务模型并继续执行', async (t) => {
  const task = makeTask('T-02', 'PAUSED', '手动暂停任务');
  const { detail, controls, api } = await mountWorkbench(t, task);
  const pauseBox = element(controls, '.pause-box');
  assert.match(pauseBox.textContent ?? '', /任务已手动暂停/);
  assertNoDiagnostics(controls);

  const subtask = element(detail, '.subtask-row');
  assert.equal(element(subtask, '.badge.PAUSED').textContent, 'PAUSED');
  const toggle = button(subtask, '调整模型');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  await click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.ok(subtask.querySelector('.subtask-model-editor [name="model"]'));

  const path = '/api/tasks/T-02/resume';
  const respond = api.defer(path);
  const resume = button(pauseBox, '继续执行');
  await act(() => {
    resume.click();
    resume.click();
  });
  assertPosts(api.writes, [path]);
  assert.equal(resume.textContent?.trim(), '正在继续…');
  assert.equal(resume.disabled, true);
  task.status = 'RUNNING';
  await respond({ ok: true });
  assert.equal(controls.querySelector('.pause-box')?.textContent, undefined);
  assert.equal(button(controls, '暂停执行').disabled, false);
});

test('工作台故障暂停保留诊断、报错日志和恢复入口', async (t) => {
  const task = makeTask('T-03', 'PAUSED_ATTENTION', '故障暂停任务');
  task.summaryReport = '执行实例异常退出';
  const { controls } = await mountWorkbench(t, task);
  const diagnostics = element(controls, '.diagnostic-box');
  assert.match(diagnostics.textContent ?? '', /暂停原因与解决建议/);
  assert.match(diagnostics.textContent ?? '', /执行实例异常退出/);
  assert.equal(button(controls, '查看报错日志').disabled, false);
  assert.equal(button(controls, '↻ 恢复执行').disabled, false);
  assert.equal(controls.querySelector('.pause-box')?.textContent, undefined);
  assert.equal(findButton(controls, '继续执行')?.textContent, undefined);
});

async function mountBoard(t: TestContext) {
  const api = mockApi(t, [
    makeTask('T-01', 'RUNNING', '执行中任务'),
    makeTask('T-02', 'PAUSED', '手动暂停任务'),
    makeTask('T-03', 'PAUSED_ATTENTION', '故障暂停任务'),
    makeTask('T-04', 'DONE', '已完成任务'),
  ]);
  const onSelectTask = t.mock.fn<(taskId: string, repoId: string) => void>();
  const board = await render(t, <MissionBoard revision={0} connection="connected"
    repoNames={new Map([[repoId, '测试仓库']])} onSelectTask={onSelectTask} />);
  await act(() => browser.happyDOM.waitUntilComplete());
  assert.equal(element(board, '.mission-stage').getAttribute('aria-busy'), 'false');
  const cards = [...board.querySelectorAll('.mission-task')];
  assert.equal(cards.length, 4);
  return { board, cards, api, onSelectTask };
}

test('总看板批量操作按可执行状态计数，阻止重复提交并提示部分失败', async (t) => {
  const { board, api, onSelectTask } = await mountBoard(t);
  const header = element(board, '.mission-header');
  const pause = button(header, '一键暂停全部 (1)');
  const resume = button(header, '一键继续全部 (1)');
  const pausePath = '/api/tasks/pause-all';
  const resumePath = '/api/tasks/resume-all';

  const respondPause = api.defer(pausePath);
  await click(pause);
  assert.equal(button(header, '正在暂停…').disabled, true);
  assert.equal(resume.disabled, true);
  await click(pause);
  await click(resume);
  assertPosts(api.writes, [pausePath]);
  await respondPause({ ok: true, pausedIds: ['T-01'], failed: [{ taskId: 'T-05', error: '暂停失败' }] });
  assert.match(element(board, '[role="alert"]').textContent ?? '', /已暂停 1 个任务 · 1 个失败：T-05（暂停失败）/);

  const respondResume = api.defer(resumePath);
  await click(resume);
  assert.equal(button(header, '正在继续…').disabled, true);
  assert.equal(pause.disabled, true);
  assert.equal(board.querySelector('[role="alert"]')?.textContent, undefined);
  await click(resume);
  assertPosts(api.writes, [pausePath, resumePath]);
  await respondResume({ ok: true, resumedIds: ['T-02'], failed: [{ taskId: 'T-06', error: '继续失败' }] });
  assert.match(element(board, '[role="alert"]').textContent ?? '', /已继续 1 个任务 · 1 个失败：T-06（继续失败）/);
  assert.equal(onSelectTask.mock.callCount(), 0);
});

test('总看板单卡快捷操作与任务主体按钮独立，快捷操作期间防重', async (t) => {
  const { board, cards: [running, paused, attention, done], api, onSelectTask } = await mountBoard(t);
  assert.equal(board.querySelectorAll('button button').length, 0);
  for (const card of [attention, done]) {
    assert.equal(card.querySelectorAll('button').length, 1);
  }

  const pause = button(running, '暂停');
  const resume = button(paused, '继续');
  const pausePath = '/api/tasks/T-01/pause';
  const resumePath = '/api/tasks/T-02/resume';
  const respondPause = api.defer(pausePath);
  await click(pause);
  assert.equal(button(running, '正在暂停…').disabled, true);
  assert.equal(resume.disabled, true);
  await click(pause);
  await click(resume);
  assertPosts(api.writes, [pausePath]);
  await respondPause({ ok: true, status: 'PAUSED', pausedSubtasks: 0, draining: false });

  const respondResume = api.defer(resumePath);
  await click(resume);
  assert.equal(button(paused, '正在继续…').disabled, true);
  await click(resume);
  assertPosts(api.writes, [pausePath, resumePath]);
  await respondResume({ ok: true });
  assert.equal(onSelectTask.mock.callCount(), 0);

  await click(element<HTMLButtonElement>(running, 'button.mission-task-main'));
  await click(element<HTMLButtonElement>(paused, 'button.mission-task-main'));
  assert.deepEqual(onSelectTask.mock.calls.map(({ arguments: args }) => args), [['T-01', repoId], ['T-02', repoId]]);
  assertPosts(api.writes, [pausePath, resumePath]);
});
