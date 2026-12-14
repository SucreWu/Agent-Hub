import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act, useState } from 'react';
import type { SiyuanGroup, WorkerProfile } from '../src/api';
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

test('切回面板不重复读取配置，恢复默认提示词须显式保存', async (t) => {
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
  await switchTab(container, 'planner');
  await switchTab(container, 'siyuan');
  const reads = settingsReads().length;
  assert.ok(reads > 0);
  assert.ok(!requests.some((item) => item.url.includes('/api/siyuan/')));
  await switchTab(container, 'planner');
  assert.equal(settingsReads().length, reads);
  const plannerPanel = container.querySelector<HTMLDivElement>('#settings-panel-planner')!;
  const promptArea = plannerPanel.querySelector<HTMLTextAreaElement>('textarea')!;
  assert.equal(promptArea.value, '自定义规划提示词');

  await click(buttonByText(plannerPanel, '恢复默认'));
  const restored = promptArea.value;
  assert.match(restored, /ownedPaths/);
  assert.equal(plannerPanel.querySelector('[role="status"]')?.textContent, '已恢复默认模板（点「保存提示词」生效）');
  assert.equal(settingsWrites().length, 0, '恢复默认不应立即写入后端');

  await switchTab(container, 'siyuan');
  await switchTab(container, 'planner');
  assert.equal(settingsReads().length, reads);
  assert.equal(promptArea.value, restored);
  assert.equal(settingsWrites().length, 0);

  await click(buttonByText(plannerPanel, '保存提示词'));
  assert.equal(settingsWrites().length, 1);
  assert.equal(settingsWrites()[0].body?.plannerPrompt, promptArea.value);
});

const savedSettings = {
  siyuanUrl: 'http://127.0.0.1:6806',
  siyuanToken: 'form-token',
  siyuanGroups: JSON.stringify([{ id: 'nb-c', name: '丙' }, { id: 'nb-a', name: '甲' }]),
};

async function openSiyuan(t: TestContext, saved: SiyuanGroup[][]) {
  function Host() {
    const [open, setOpen] = useState(true);
    return open && drawer({ onClose: () => setOpen(false), onSiyuanGroupsSaved: (groups) => saved.push(groups) });
  }
  const container = await render(t, <Host />);
  await switchTab(container, 'siyuan');
  return container;
}

test('显式导入仅更新候选，保留勾选顺序与暂不可见分组，部分勾选后保存并回调', async (t) => {
  const requests: string[] = [];
  const puts: Array<Record<string, unknown>> = [];
  const discoveries: Array<Record<string, unknown>> = [];
  const savedGroups: SiyuanGroup[][] = [];
  const newGroup = { id: 'nb-d', name: '丁' };
  let remoteGroups = [{ id: 'nb-a', name: '甲' }, { id: 'nb-b', name: '乙' }, newGroup];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push((init?.method ?? 'GET') + ' ' + url);
    if (url === '/api/siyuan/groups/discover') {
      discoveries.push(JSON.parse(String(init?.body)));
      return Response.json({ baseUrl: savedSettings.siyuanUrl, groups: remoteGroups });
    }
    if (url === '/api/settings' && init?.method === 'PUT') {
      puts.push(JSON.parse(String(init.body)));
      return Response.json(savedSettings);
    }
    return Response.json(savedSettings);
  });

  const container = await openSiyuan(t, savedGroups);
  assert.ok(requests.length > 0 && requests.every((call) => call === 'GET /api/settings'));
  assert.equal(savedGroups.length, 0);
  assert.equal(notebookCheckbox(container, 'nb-c').checked, true);
  assert.equal(notebookCheckbox(container, 'nb-a').checked, true);

  await click(buttonByText(container, '从思源导入分组'));
  assert.deepEqual(discoveries, [{ siyuanUrl: 'http://127.0.0.1:6806', siyuanToken: 'form-token' }]);
  assert.equal(notebookCheckbox(container, '乙').checked, false, '导入不应自动全选');
  assert.equal(notebookCheckbox(container, 'nb-c').checked, true, '暂不可见的已存分组应保留勾选');
  assert.match(container.textContent!, /丙（ID：nb-c）/);
  assert.equal(puts.length, 0);

  // 先取消甲，再按乙、甲的顺序勾选。
  await click(notebookCheckbox(container, '甲'));
  await click(notebookCheckbox(container, '乙'));
  await click(notebookCheckbox(container, '甲'));

  remoteGroups = [{ id: 'nb-b', name: '乙' }, { id: 'nb-a', name: '甲' }, newGroup];
  await click(buttonByText(container, '从思源导入分组'));
  assert.equal(notebookCheckbox(container, 'nb-c').checked, true);
  assert.equal(notebookCheckbox(container, '乙').checked, true);
  assert.equal(notebookCheckbox(container, '甲').checked, true);
  assert.equal(notebookCheckbox(container, '丁').checked, false);
  assert.equal(puts.length, 0);

  await click(buttonByText(container, '保存配置'));
  assert.equal(puts.length, 1);
  const expected = [{ id: 'nb-c', name: '丙' }, { id: 'nb-b', name: '乙' }, { id: 'nb-a', name: '甲' }];
  assert.deepEqual(JSON.parse(String(puts[0].siyuanGroups)), expected);
  assert.deepEqual(savedGroups, [expected]);
});

test('取消设置时不保存新导入的思源分组', async (t) => {
  const saved: SiyuanGroup[][] = [];
  const calls: string[] = [];
  const connection = { siyuanUrl: 'http://127.0.0.1:6807', siyuanToken: 'temporary-token' };
  let discovered: unknown;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init?.method && init.method !== 'GET') calls.push(init.method + ' ' + url);
    if (url === '/api/siyuan/groups/discover') {
      discovered = JSON.parse(String(init?.body));
      return Response.json({ baseUrl: connection.siyuanUrl, groups: [{ id: 'nb-new', name: '新笔记' }] });
    }
    return Response.json({});
  });

  const container = await openSiyuan(t, saved);
  assert.equal(container.querySelector('input[type="checkbox"]'), null);
  await typeText(container.querySelector<HTMLInputElement>('[name="siyuanUrl"]')!, connection.siyuanUrl);
  await typeText(container.querySelector<HTMLInputElement>('[name="siyuanToken"]')!, connection.siyuanToken);
  await click(buttonByText(container, '从思源导入分组'));
  assert.deepEqual(discovered, connection);
  await click(notebookCheckbox(container, '新笔记'));
  assert.equal(notebookCheckbox(container, '新笔记').checked, true);
  await act(() => { container.querySelector('dialog')!.dispatchEvent(new browser.Event('cancel', { cancelable: true })); });
  assert.equal(container.querySelector('dialog'), null);
  assert.deepEqual(calls, ['POST /api/siyuan/groups/discover']);
  assert.equal(saved.length, 0);
});

test('导入失败、测试连接及保存失败的反馈符合预期', async (t) => {
  const savedGroups: SiyuanGroup[][] = [];
  const calls: string[] = [];
  let failDiscover = true;
  let failSave = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/api/siyuan/groups/discover') {
      if (failDiscover) return Response.json({ ok: false, error: '无法连接思源 API' }, { status: 502 });
      return Response.json({ baseUrl: savedSettings.siyuanUrl, groups: [{ id: 'nb-a', name: '甲' }] });
    }
    if (url === '/api/siyuan/test') {
      return Response.json({
        notebookId: null,
        notebooks: [
          { id: 'nb-a', name: '甲', closed: false },
          { id: 'nb-b', name: '乙', closed: false },
          { id: 'nb-closed', name: '已关闭', closed: true },
        ],
      });
    }
    if (url === '/api/settings' && init?.method === 'PUT') {
      if (failSave) return Response.json({ ok: false, error: '思源设置保存冲突' }, { status: 409 });
      return Response.json(savedSettings);
    }
    return Response.json(savedSettings);
  });

  const container = await openSiyuan(t, savedGroups);
  await click(buttonByText(container, '从思源导入分组'));
  assert.equal(container.querySelector('[role="alert"]')?.textContent, '无法连接思源 API');
  assert.equal(notebookCheckbox(container, 'nb-a').checked, true);
  assert.equal(notebookCheckbox(container, 'nb-c').checked, true);

  failDiscover = false;
  await click(buttonByText(container, '从思源导入分组'));
  assert.equal(container.querySelector('[role="alert"]'), null);
  assert.equal(notebookCheckbox(container, '甲').checked, true);

  await click(buttonByText(container, '测试连接'));
  assert.equal(notebookCheckbox(container, '甲').checked, true);
  assert.equal(notebookCheckbox(container, '乙').checked, false);
  assert.doesNotMatch(container.textContent!, /已关闭/);
  assert.ok(calls.includes('POST /api/siyuan/test'));

  await click(notebookCheckbox(container, '乙'));
  failSave = true;
  await click(buttonByText(container, '保存配置'));
  assert.equal(container.querySelector('[role="alert"]')?.textContent, '思源设置保存冲突');
  assert.equal(notebookCheckbox(container, '乙').checked, true);
  assert.equal(savedGroups.length, 0);

  failSave = false;
  await click(buttonByText(container, '保存配置'));
  assert.deepEqual(savedGroups, [[{ id: 'nb-c', name: '丙' }, { id: 'nb-a', name: '甲' }, { id: 'nb-b', name: '乙' }]]);
});
