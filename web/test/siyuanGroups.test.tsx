import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act, useState } from 'react';
import type { SiyuanGroup } from '../src/api';
import { SettingsDrawer } from '../src/SettingsDrawer';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, HTMLElement: browser.HTMLElement, Event: browser.Event,
  FormData: browser.FormData, ResizeObserver: browser.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
after(() => browser.happyDOM.close());

const savedSettings = {
  siyuanUrl: 'http://127.0.0.1:6806',
  siyuanToken: 'form-token',
  siyuanGroups: JSON.stringify([{ id: 'nb-c', name: '丙' }, { id: 'nb-a', name: '甲' }]),
};

async function renderDrawer(t: TestContext, overrides: {
  onClose?: () => void;
  onSiyuanGroupsSaved?: (groups: SiyuanGroup[]) => void;
} = {}) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => { await act(() => root.unmount()); container.remove(); });
  function DrawerHost() {
    const [open, setOpen] = useState(true);
    return open && (
      <SettingsDrawer repos={[]} workers={[]} onRepoSaved={() => {}} onWorkerSaved={() => {}}
        onClose={() => { setOpen(false); overrides.onClose?.(); }}
        onSiyuanGroupsSaved={overrides.onSiyuanGroupsSaved} />
    );
  }
  await act(() => root.render(<DrawerHost />));
  await act(() => container.querySelector<HTMLButtonElement>('#settings-tab-siyuan')!.click());
  return container;
}

function checkbox(container: HTMLElement, id: string): HTMLInputElement {
  const label = Array.from(container.querySelectorAll<HTMLLabelElement>('label'))
    .find((item) => item.querySelector('input[type="checkbox"]')?.parentElement?.textContent?.includes(id));
  const input = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(input, `找不到笔记本 ${id} 的勾选框`);
  return input;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((item) => item.textContent === text);
  assert.ok(button, `找不到按钮 ${text}`);
  return button;
}

async function click(element: HTMLElement) {
  await act(() => { element.click(); });
}

test('打开思源设置只读取本地配置，不自动测试连接、全选或 PUT', async (t) => {
  const requests: Array<{ url: string; method: string }> = [];
  let savedCallback = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET' });
    return Response.json(savedSettings);
  });

  const container = await renderDrawer(t, { onSiyuanGroupsSaved: () => { savedCallback++; } });
  assert.ok(requests.some((item) => item.url === '/api/settings'));
  assert.ok(requests.every((item) => item.url === '/api/settings' && item.method === 'GET'));
  assert.equal(checkbox(container, '丙').checked, true);
  assert.equal(checkbox(container, '甲').checked, true);
  assert.equal(savedCallback, 0);
});

test('显式导入仅更新候选，保留勾选顺序与暂不可见分组，部分勾选后保存并回调', async (t) => {
  const puts: Array<Record<string, unknown>> = [];
  const discoveries: Array<Record<string, unknown>> = [];
  const savedGroups: SiyuanGroup[][] = [];
  const newGroup = { id: 'nb-d', name: '丁' };
  let remoteGroups = [{ id: 'nb-a', name: '甲' }, { id: 'nb-b', name: '乙' }, newGroup];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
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

  const container = await renderDrawer(t, { onSiyuanGroupsSaved: (groups) => { savedGroups.push(groups); } });
  assert.equal(checkbox(container, 'nb-c').checked, true);
  assert.equal(checkbox(container, 'nb-a').checked, true);

  await click(buttonByText(container, '从思源导入分组'));
  assert.deepEqual(discoveries, [{ siyuanUrl: 'http://127.0.0.1:6806', siyuanToken: 'form-token' }]);
  assert.equal(checkbox(container, '乙').checked, false, '导入不应自动全选');
  assert.equal(checkbox(container, 'nb-c').checked, true, '暂不可见的已存分组应保留勾选');
  assert.match(container.textContent!, /丙（ID：nb-c）/);
  assert.equal(puts.length, 0);

  // 先取消甲，再按乙、甲的顺序勾选。
  await click(checkbox(container, '甲'));
  await click(checkbox(container, '乙'));
  await click(checkbox(container, '甲'));

  remoteGroups = [{ id: 'nb-b', name: '乙' }, { id: 'nb-a', name: '甲' }, newGroup];
  await click(buttonByText(container, '从思源导入分组'));
  assert.equal(checkbox(container, 'nb-c').checked, true);
  assert.equal(checkbox(container, '乙').checked, true);
  assert.equal(checkbox(container, '甲').checked, true);
  assert.equal(checkbox(container, '丁').checked, false);
  assert.equal(puts.length, 0);

  await click(buttonByText(container, '保存配置'));
  assert.equal(puts.length, 1);
  assert.deepEqual(JSON.parse(String(puts[0].siyuanGroups)), [
    { id: 'nb-c', name: '丙' },
    { id: 'nb-b', name: '乙' },
    { id: 'nb-a', name: '甲' },
  ]);
  assert.deepEqual(savedGroups, [[{ id: 'nb-c', name: '丙' }, { id: 'nb-b', name: '乙' }, { id: 'nb-a', name: '甲' }]]);
});

test('关闭按钮与取消事件均不保存已勾选变更', async (t) => {
  const methods: string[] = [];
  const discoveries: Array<Record<string, unknown>> = [];
  let savedCallback = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    methods.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/api/siyuan/groups/discover') {
      discoveries.push(JSON.parse(String(init?.body)));
      return Response.json({ baseUrl: 'http://127.0.0.1:6807', groups: [{ id: 'nb-new', name: '新笔记' }] });
    }
    return Response.json({});
  });

  for (const dismiss of ['close', 'cancel']) {
    const container = await renderDrawer(t, { onSiyuanGroupsSaved: () => { savedCallback++; } });
    assert.equal(container.querySelector<HTMLInputElement>('[name="siyuanUrl"]')!.value, '');
    assert.equal(container.querySelector('input[type="checkbox"]'), null);
    container.querySelector<HTMLInputElement>('[name="siyuanUrl"]')!.value = 'http://127.0.0.1:6807';
    container.querySelector<HTMLInputElement>('[name="siyuanToken"]')!.value = 'temporary-token';
    await click(buttonByText(container, '从思源导入分组'));
    await click(checkbox(container, '新笔记'));
    assert.equal(checkbox(container, '新笔记').checked, true);

    const beforeDismiss = methods.length;
    if (dismiss === 'close') {
      await click(buttonByText(container, '关闭'));
    } else {
      await act(() => { container.querySelector('dialog')!.dispatchEvent(new browser.Event('cancel', { cancelable: true })); });
    }
    assert.equal(container.querySelector('dialog'), null);
    assert.equal(methods.length, beforeDismiss);
  }
  assert.deepEqual(discoveries, [
    { siyuanUrl: 'http://127.0.0.1:6807', siyuanToken: 'temporary-token' },
    { siyuanUrl: 'http://127.0.0.1:6807', siyuanToken: 'temporary-token' },
  ]);
  assert.equal(methods.filter((call) => call.startsWith('PUT ')).length, 0);
  assert.equal(savedCallback, 0);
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

  const container = await renderDrawer(t, { onSiyuanGroupsSaved: (groups) => { savedGroups.push(groups); } });
  await click(buttonByText(container, '从思源导入分组'));
  assert.equal(container.querySelector('[role="alert"]')?.textContent, '无法连接思源 API');
  assert.equal(checkbox(container, 'nb-a').checked, true);
  assert.equal(checkbox(container, 'nb-c').checked, true);

  failDiscover = false;
  await click(buttonByText(container, '从思源导入分组'));
  assert.equal(container.querySelector('[role="alert"]'), null);
  assert.equal(checkbox(container, '甲').checked, true);

  await click(buttonByText(container, '测试连接'));
  assert.equal(checkbox(container, '甲').checked, true);
  assert.equal(checkbox(container, '乙').checked, false);
  assert.doesNotMatch(container.textContent!, /已关闭/);
  assert.ok(calls.includes('POST /api/siyuan/test'));

  await click(checkbox(container, '乙'));
  failSave = true;
  await click(buttonByText(container, '保存配置'));
  assert.equal(container.querySelector('[role="alert"]')?.textContent, '思源设置保存冲突');
  assert.equal(checkbox(container, '乙').checked, true);
  assert.equal(savedGroups.length, 0);

  failSave = false;
  await click(buttonByText(container, '保存配置'));
  assert.deepEqual(savedGroups, [[{ id: 'nb-c', name: '丙' }, { id: 'nb-a', name: '甲' }, { id: 'nb-b', name: '乙' }]]);
});
