import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act, useState } from 'react';
import type { WorkerProfile } from '../src/api';
import { SettingsDrawer } from '../src/SettingsDrawer';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, HTMLElement: browser.HTMLElement, Event: browser.Event,
  KeyboardEvent: browser.KeyboardEvent, FormData: browser.FormData, ResizeObserver: browser.ResizeObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
after(() => browser.happyDOM.close());

const baseWorker: WorkerProfile = {
  id: 'codex-main', name: '主力', engine: 'codex', commandPath: '', model: '', reasoningEffort: '',
  maxConcurrency: 1, permission: 'workspace-write', extraArgs: [], envVars: {}, systemPrompt: '',
  status: 'AVAILABLE', lastError: null,
};

async function render(t: TestContext, element: React.ReactElement) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => { await act(() => root.unmount()); container.remove(); });
  await act(() => root.render(element));
  return container;
}

async function typeText(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const proto = field.tagName === 'INPUT' ? browser.HTMLInputElement.prototype : browser.HTMLTextAreaElement.prototype;
  await act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(() => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
}

async function click(element: HTMLElement) {
  await act(() => { element.click(); });
}

function notebookCheckbox(root: ParentNode, name: string): HTMLInputElement {
  const label = [...root.querySelectorAll<HTMLLabelElement>('label')]
    .find((item) => item.querySelector('input[type="checkbox"]') && item.textContent?.includes(name));
  const input = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(input, `找不到笔记本 ${name} 的勾选框`);
  return input;
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === text);
  assert.ok(found, `未找到按钮：${text}`);
  return found;
}

async function switchTab(container: HTMLElement, id: 'repos' | 'workers' | 'planner' | 'siyuan') {
  await click(container.querySelector<HTMLButtonElement>(`#settings-tab-${id}`)!);
  const panel = container.querySelector<HTMLDivElement>(`#settings-panel-${id}`)!;
  assert.equal(panel.hidden, false, `${id} 面板应可见`);
}

function drawer(props: Partial<Parameters<typeof SettingsDrawer>[0]> = {}) {
  return (
    <SettingsDrawer repos={[]} workers={[]} onRepoSaved={() => {}} onWorkerSaved={() => {}} onClose={() => {}} {...props} />
  );
}

test('四个面板同时挂载，切 Tab 保留输入与探测草稿，思源导入不隐式保存且关闭不保存', async (t) => {
  const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  let closed = 0;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    requests.push({ url: target, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (target === '/api/settings' && method === 'GET') {
      return Response.json({
        siyuanUrl: 'http://127.0.0.1:6806', siyuanToken: 'saved-token',
        siyuanGroups: JSON.stringify([{ id: 'nb-1', name: '笔记本一' }]),
        plannerPrompt: '已保存的规划提示词',
      });
    }
    if (target === '/api/repos/inspect') {
      return Response.json({
        path: 'D:\\repos', mode: 'multi', isGitRepo: false,
        repos: [
          { name: 'alpha', path: 'D:\\repos\\alpha', currentBranch: 'main', branches: ['main', 'dev'], suggestedDefaultBranch: 'main', alreadyAdded: false },
        ],
      });
    }
    if (target === '/api/siyuan/groups/discover') {
      return Response.json({
        baseUrl: 'http://127.0.0.1:6807',
        groups: [{ id: 'nb-1', name: '笔记本一' }, { id: 'nb-2', name: '笔记本二' }],
      });
    }
    return Response.json({});
  });

  function DrawerHost() {
    const [open, setOpen] = useState(true);
    return open ? drawer({ workers: [baseWorker], onClose: () => { setOpen(false); closed++; } }) : null;
  }
  const container = await render(t, <DrawerHost />);
  const dialog = container.querySelector<HTMLDialogElement>('dialog.settings-drawer')!;
  assert.equal(dialog.open, true, '抽屉应通过 showModal 打开');
  const panelIds = ['repos', 'workers', 'planner', 'siyuan'] as const;
  const panels = Object.fromEntries(panelIds.map((id) => [id, container.querySelector<HTMLDivElement>(`#settings-panel-${id}`)!]));
  assert.deepEqual(panelIds.map((id) => panels[id].hidden), [false, true, true, true]);

  await typeText(panels.repos.querySelector<HTMLInputElement>('input[name="repoPath"]')!, 'D:\\repos');
  await click(buttonByText(panels.repos, '检测目录'));
  await typeText(panels.repos.querySelector<HTMLInputElement>('input[name="verifyCommand"]')!, 'npm run verify');
  await choose(panels.repos.querySelector<HTMLSelectElement>('li[data-path] select')!, 'dev');

  await switchTab(container, 'workers');
  const workerName = panels.workers.querySelector<HTMLInputElement>('input[name="name"]')!;
  await typeText(workerName, '草稿工人');
  await typeText(panels.workers.querySelector<HTMLTextAreaElement>('textarea[name="envVars"]')!, '{"DRAFT":"1"}');

  await switchTab(container, 'planner');
  const promptArea = panels.planner.querySelector<HTMLTextAreaElement>('textarea')!;
  assert.equal(promptArea.value, '已保存的规划提示词');
  await typeText(promptArea, '未保存的规划草稿');

  await switchTab(container, 'siyuan');
  await typeText(panels.siyuan.querySelector<HTMLInputElement>('input[name="siyuanUrl"]')!, 'http://127.0.0.1:6807');
  await click(buttonByText(panels.siyuan, '从思源导入分组'));
  const newNotebook = notebookCheckbox(panels.siyuan, '笔记本二');
  assert.equal(newNotebook.checked, false);
  await click(newNotebook);
  assert.equal(newNotebook.checked, true);
  assert.equal(notebookCheckbox(panels.siyuan, '笔记本一').checked, true);

  await switchTab(container, 'planner');
  assert.equal(promptArea.value, '未保存的规划草稿');
  await switchTab(container, 'workers');
  assert.equal(workerName.value, '草稿工人');
  assert.equal(panels.workers.querySelector<HTMLTextAreaElement>('textarea[name="envVars"]')!.value, '{"DRAFT":"1"}');
  await switchTab(container, 'repos');
  assert.equal(panels.repos.querySelector<HTMLInputElement>('input[name="repoPath"]')!.value, 'D:\\repos');
  assert.equal(panels.repos.querySelector<HTMLInputElement>('input[name="verifyCommand"]')!.value, 'npm run verify');
  assert.equal(panels.repos.querySelector<HTMLSelectElement>('li[data-path] select')!.value, 'dev');
  assert.equal(panels.repos.querySelector<HTMLLIElement>('li[data-path]')!.dataset.path, 'D:\\repos\\alpha');

  const isSaveRequest = (item: { url: string; method: string }) =>
    item.method === 'PUT' || item.method === 'PATCH' || item.method === 'DELETE' ||
    (item.method === 'POST' && (item.url === '/api/repos' || item.url === '/api/workers'));
  assert.deepEqual(requests.filter(isSaveRequest), [], '切 Tab 与思源导入不应触发保存请求');
  assert.ok(requests.some((item) => item.url === '/api/siyuan/groups/discover' && item.body?.siyuanUrl === 'http://127.0.0.1:6807'));

  await click(buttonByText(container, '关闭'));
  assert.equal(closed, 1);
  assert.equal(container.querySelector('dialog'), null);
  assert.deepEqual(requests.filter(isSaveRequest), [], '关闭抽屉不应保存任何未提交草稿');
});

test('方向键、Home、End 切换 Tab 并同步焦点与 roving tabIndex', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const container = await render(t, drawer());
  const tabIds = ['repos', 'workers', 'planner', 'siyuan'] as const;
  const tabs = tabIds.map((id) => container.querySelector<HTMLButtonElement>(`#settings-tab-${id}`)!);

  const press = async (key: string) => {
    const current = document.activeElement as HTMLButtonElement;
    const event = new browser.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    await act(() => { current.dispatchEvent(event); });
    return event;
  };
  const assertSelected = (index: number) => {
    tabIds.forEach((id, position) => {
      assert.equal(tabs[position].getAttribute('aria-selected'), String(position === index));
      assert.equal(tabs[position].tabIndex, position === index ? 0 : -1);
      assert.equal(container.querySelector<HTMLDivElement>(`#settings-panel-${id}`)!.hidden, position !== index);
    });
    assert.equal(document.activeElement, tabs[index]);
  };

  await act(() => tabs[0].focus());
  assertSelected(0);
  assert.equal((await press('ArrowRight')).defaultPrevented, true);
  assertSelected(1);
  await press('End');
  assertSelected(3);
  await press('ArrowRight');
  assertSelected(0);
  await press('ArrowLeft');
  assertSelected(3);
  await press('Home');
  assertSelected(0);
  assert.equal((await press('Tab')).defaultPrevented, false, '未处理的按键不应阻止默认行为');
});

test('隐藏面板挂载即读取配置且切 Tab 不重复请求，恢复默认提示词须显式保存', async (t) => {
  const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    requests.push({ url: target, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (target === '/api/settings' && method === 'GET') {
      return Response.json({ plannerPrompt: '自定义规划提示词', siyuanUrl: 'http://127.0.0.1:6806', siyuanToken: 'token' });
    }
    return Response.json({});
  });

  const container = await render(t, drawer());
  const settingsReads = () => requests.filter((item) => item.url === '/api/settings' && item.method === 'GET');
  const settingsWrites = () => requests.filter((item) => item.url === '/api/settings' && item.method === 'PUT');
  assert.equal(settingsReads().length, 2, '规划与思源隐藏面板挂载时应各读取一次配置');
  assert.equal(container.querySelector<HTMLDivElement>('#settings-panel-planner')!.hidden, true);
  assert.equal(container.querySelector<HTMLDivElement>('#settings-panel-siyuan')!.hidden, true);
  assert.equal(settingsWrites().length, 0);
  assert.ok(!requests.some((item) => item.url.includes('/api/siyuan/')));

  await switchTab(container, 'workers');
  await switchTab(container, 'planner');
  await switchTab(container, 'siyuan');
  assert.equal(settingsReads().length, 2, '切回已挂载面板不应重复读取配置');

  await switchTab(container, 'planner');
  const plannerPanel = container.querySelector<HTMLDivElement>('#settings-panel-planner')!;
  const promptArea = plannerPanel.querySelector<HTMLTextAreaElement>('textarea')!;
  assert.equal(promptArea.value, '自定义规划提示词');

  await click(buttonByText(plannerPanel, '恢复默认'));
  assert.match(promptArea.value, /^你是架构师，请针对以下需求给出清晰可审批的技术方案和子任务拆解/);
  assert.equal(plannerPanel.querySelector('[role="status"]')?.textContent, '已恢复默认模板（点「保存提示词」生效）');
  assert.equal(settingsWrites().length, 0, '恢复默认不应立即写入后端');

  await switchTab(container, 'repos');
  await switchTab(container, 'planner');
  assert.match(promptArea.value, /^你是架构师/);
  assert.equal(settingsWrites().length, 0);

  await click(buttonByText(plannerPanel, '保存提示词'));
  assert.equal(settingsWrites().length, 1);
  assert.equal(settingsWrites()[0].body?.plannerPrompt, promptArea.value);
});
