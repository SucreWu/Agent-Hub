import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act, StrictMode } from 'react';
import type { TaskRecord, WorkerProfile } from '../src/api';

const browser = new Window({ url: 'http://localhost/' });
class TestSocket {
  static current: TestSocket;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() { TestSocket.current = this; }
  close() {}
}
Object.assign(globalThis, { window: browser, document: browser.document, HTMLElement: browser.HTMLElement,
  Node: browser.Node, Event: browser.Event, ResizeObserver: browser.ResizeObserver, WebSocket: TestSocket,
  IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const { default: App } = await import('../src/App');
after(() => browser.happyDOM.close());

const now = '2026-12-10T00:00:00Z';
const codex: WorkerProfile = { id: 'codex-main', name: '开发工人', status: 'AVAILABLE', engine: 'codex',
  model: '', reasoningEffort: '', permission: 'workspace-write', commandPath: '', systemPrompt: '',
  extraArgs: [], envVars: {}, maxConcurrency: 1, lastError: null };
const workers = [codex, { ...codex, id: 'kimi-coder', name: '备用工人', engine: 'kimi' as const }];
const localStats = { totalRuns: 1, totalInputTokens: 3, totalCachedInputTokens: 0, totalOutputTokens: 1,
  byModel: [], lastUsedAt: now };

async function mount(t: TestContext, status: string) {
  const task: TaskRecord = { id: 'T', repoId: 'R', title: '配置测试', requirement: '运行 CLI', status, architectDriver: 'cli',
    proposalVersion: 5, proposalMarkdown: '测试方案', approvalComment: '', integrationBranch: null, mergeCommit: null,
    summaryReport: '', siyuanNotebookId: null, siyuanBaseUrl: null, updatedAt: now };
  const subtask = { id: 'S', wave: 1, title: '开发', workerId: 'codex-main', status: 'PENDING',
    ownedPaths: [], prompt: '开发', model: '', reasoningEffort: '', sessionId: null, diffText: '', lastOutput: '', errorMessage: null };
  const reads: string[] = [];
  const writes: { method: string; path: string; body: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const { pathname: path, search } = new URL(input, 'http://localhost/');
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      const body = JSON.parse(String(init?.body));
      writes.push({ method, path, body });
      if (method === 'PATCH') {
        Object.assign(subtask, { model: body.model, reasoningEffort: body.reasoningEffort });
        if (task.status === 'PENDING_APPROVAL') task.proposalVersion++;
      }
      return Response.json({ ok: true });
    }
    reads.push(path + search);
    if (path === '/api/cli/models') return Response.json({ loadedAt: now, engines: Object.fromEntries(
      workers.map(({engine}) => [engine, { engine, models: [{ id: engine + '-new', label: '候选模型' }],
        supportedEfforts: ['low', 'high'], source: 'cli', loadedAt: now, defaultModel: null, workerIds: [] }])) });
    if (path === '/api/cli/usage') return Response.json({ fetchedAt: now, items: [
      { engine: 'codex', workerIds: ['codex-main'], quotaStatus: 'available', fetchedAt: now, remainingSummary: '剩余 82%',
        windows: [{ label: '5 小时', remainingPercent: 82, usedPercent: 18, resetsAt: now }], localStats },
      { engine: 'kimi', workerIds: ['kimi-coder'], quotaStatus: 'unavailable', fetchedAt: now, remainingSummary: '仅提供本地累计', windows: [], localStats },
    ] });
    if (path === '/api/overview') return Response.json({ workers, tasks: [] });
    if (path === '/api/repos') return Response.json([{ id: 'R', name: '仓库' }]);
    if (path === '/api/workers') return Response.json(workers);
    if (path === '/api/tasks') return Response.json([task]);
    if (path === '/api/tasks/T') return Response.json({ task, subtasks: status === 'NEW' ? [] : [subtask], logs: [] });
    if (path === '/api/settings') return Response.json({});
    if (path === '/api/siyuan/groups') return Response.json({ baseUrl: '', groups: [] });
    if (path.endsWith('/siyuan/document')) return Response.json(null);
    if (path.endsWith('/chat')) return Response.json({ taskId: 'T', streamId: '端到端', seq: 0, activeTurn: null, queue: [] });
    return Response.json([]);
  });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });
  await act(async () => root.render(<StrictMode><App /></StrictMode>));
  return { reads, writes };
}

async function click(label: string, scope: ParentNode = document) {
  const button = [...scope.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
  assert.ok(button, '找不到按钮 ' + label);
  await act(async () => button.click());
}

async function choose(scope: ParentNode, selector: string, value: string) {
  const select = scope.querySelector<HTMLSelectElement>(selector);
  assert.ok(select);
  assert.ok([...select.options].some((option) => option.value === value), '找不到选项 ' + value);
  await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
}

test('严格模式启动、切换页面、打开设置和刷新配额只加载一次模型目录', async (t) => {
  const { reads } = await mount(t, 'NEW');
  await click('任务工作台');
  await click('设置');
  await click('关闭', document.querySelector('.settings-drawer')!);
  await click('模型用量');
  assert.equal(document.querySelector('.usage-panel [role="meter"]')?.getAttribute('aria-valuenow'), '82');
  assert.match(document.querySelector('.usage-panel')!.textContent!, /仅提供本地累计/);
  await click('刷新剩余用量');
  assert.ok(reads.includes('/api/cli/usage?refresh=1'));
  await click('总看板');
  await act(async () => { TestSocket.current.onopen?.(); TestSocket.current.onopen?.(); });
  assert.equal(reads.filter((url) => url === '/api/cli/models').length, 1);
});

for (const status of ['PENDING_APPROVAL', 'PAUSED_ATTENTION']) {
  test(status + ' 子任务保存所选模型和强度，只有待审修改携带所见方案版本', async (t) => {
    const { writes } = await mount(t, status);
    await click('任务工作台');
    const bar = document.querySelector('.subtask-model-bar')!;
    await click('调整模型', bar);
    await choose(bar, '[name="model"]', 'codex-new');
    await choose(bar, '[name="reasoningEffort"]', 'high');
    await click('保存模型设置', bar);
    assert.deepEqual(writes, [{ method: 'PATCH', path: '/api/subtasks/S', body: {
      model: 'codex-new', reasoningEffort: 'high', ...(status === 'PENDING_APPROVAL' && { proposalVersion: 5 }),
    } }]);
  });
}

test('规划工人切换后使用新实例目录，提交当次模型和强度', async (t) => {
  const { writes } = await mount(t, 'NEW');
  await click('任务工作台');
  const form = document.querySelector('.plan-actions')!;
  await choose(form, '[aria-label="规划 CLI"]', 'kimi-coder');
  await choose(form, '[name="model"]', 'kimi-new');
  await choose(form, '[name="reasoningEffort"]', 'low');
  await click('生成方案', form);
  assert.deepEqual(writes, [{ method: 'POST', path: '/api/tasks/T/plan', body: {
    workerId: 'kimi-coder', model: 'kimi-new', reasoningEffort: 'low',
  } }]);
});
