import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act, useState } from 'react';
import type { CliModelCatalog, CliModelCatalogEntry, CliUsageResponse, WorkerProfile } from '../src/api';
import { MissionBoard } from '../src/MissionBoard';
import { SettingsDrawer } from '../src/SettingsDrawer';
import { TaskChat, useTaskChat } from '../src/TaskChat';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, HTMLElement: browser.HTMLElement, Event: browser.Event,
  FormData: browser.FormData, ResizeObserver: browser.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
after(() => browser.happyDOM.close());

const now = '2026-01-01T00:00:00Z';
const baseWorker: WorkerProfile = {
  id: 'codex-main', name: '主力', engine: 'codex', commandPath: '', model: '默认模型甲', reasoningEffort: 'low',
  maxConcurrency: 1, permission: 'workspace-write', extraArgs: [], envVars: {}, systemPrompt: '', status: 'AVAILABLE', lastError: null,
};
const workers = [baseWorker, { ...baseWorker, id: 'kimi-coder', engine: 'kimi' as const, model: '默认模型乙' }];
function entry(engine: WorkerProfile['engine']): CliModelCatalogEntry {
  return { engine, loadedAt: now, defaultModel: null, supportedEfforts: ['low', 'high'], source: 'cli', workerIds: [],
    models: [{ id: engine === 'codex' ? '默认模型甲' : '默认模型乙', label: '默认候选' }, { id: `${engine}-other`, label: '备选模型' }] };
}
const catalog: CliModelCatalog = { loadedAt: now, engines: {
  codex: entry('codex'), kimi: entry('kimi'), agy: entry('agy'), custom: entry('custom'),
} };

async function render(t: TestContext, element: React.ReactElement) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => { await act(() => root.unmount()); container.remove(); });
  await act(() => root.render(element));
  return container;
}
async function choose(select: HTMLSelectElement, value: string) {
  await act(() => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
}
async function typeText(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const proto = field.tagName === 'INPUT' ? browser.HTMLInputElement.prototype : browser.HTMLTextAreaElement.prototype;
  await act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('设置保存自定义模型与强度，切换引擎移除旧默认值', async (t) => {
  const writes: Partial<WorkerProfile>[] = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/api/workers' && init?.method === 'POST') {
      const payload = JSON.parse(init.body);
      writes.push(payload);
      return Response.json({ ...baseWorker, ...payload });
    }
    return Response.json({});
  });
  const container = await render(t, <SettingsDrawer repos={[]} workers={workers} modelCatalog={catalog}
    onRepoSaved={() => {}} onWorkerSaved={() => {}} onClose={() => {}} />);
  await act(() => container.querySelector<HTMLButtonElement>('#settings-tab-workers')!.click());
  const form = container.querySelector<HTMLFormElement>('#settings-panel-workers form')!;
  const model = form.querySelector<HTMLSelectElement>('[name="model"]')!;
  assert.equal(model.value, '默认模型甲');
  await choose(model, 'codex-other');
  await choose(model, model.querySelector<HTMLOptionElement>('[data-custom]')!.value);
  await typeText(form.querySelector<HTMLInputElement>('input[name="model"]')!, '自定义甲');
  await choose(form.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!, 'high');
  const command = form.querySelector<HTMLInputElement>('[name="commandPath"]')!;
  const save = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  assert.equal(command.required, true);
  await typeText(command, '   ');
  await act(() => save.click());
  assert.equal(writes.length, 0);
  assert.match(form.querySelector('[role="alert"]')?.textContent ?? '', /请填写 CLI 命令路径/);
  await typeText(command, 'codex.cmd');
  await act(() => save.click());
  assert.equal(writes.length, 1);
  assert.equal(writes[0].commandPath, 'codex.cmd');
  assert.equal(writes[0].model, '自定义甲');
  assert.equal(writes[0].reasoningEffort, 'high');
  await choose(form.querySelector<HTMLSelectElement>('[name="engine"]')!, 'kimi');
  assert.equal(form.querySelector<HTMLSelectElement>('[name="model"]')?.value, '');
  assert.ok(form.querySelector('option[value="kimi-other"]'));
  assert.equal(form.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')?.value, '');
  assert.equal(command.required, true);
  await typeText(command, '   ');
  await act(() => save.click());
  assert.equal(writes.length, 1);
  assert.match(form.querySelector('[role="alert"]')?.textContent ?? '', /请填写 CLI 命令路径/);
  await typeText(command, 'C:\\CLI Tools\\kimi.exe');
  await act(() => save.click());
  assert.equal(writes[1]?.commandPath, 'C:\\CLI Tools\\kimi.exe');
});

test('排队咨询发出模型和强度，历史消息回显覆写，跨 CLI 后回到工人默认', async (t) => {
  const writes: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init?.method === 'POST') {
      const payload = JSON.parse(init.body);
      writes.push(payload);
      return Response.json({ delivery: 'queue', status: 'queued', message: {
        id: writes.length, taskId: 'T', mode: 'diagnose', role: 'user', createdAt: now, content: payload.message, ...payload,
      } });
    }
    return Response.json(String(url).endsWith('/chat') ? { taskId: 'T', streamId: 'stream', seq: 0, activeTurn: null, queue: [] } : []);
  });
  function Harness() {
    const chat = useTaskChat('T', true);
    const [id, setId] = useState('codex-main');
    return <TaskChat active busy={chat.busy} connection="connected" taskStatus="PENDING_APPROVAL" thread={chat.thread}
      workers={workers} workerId={id} subtasks={[]} modelCatalog={catalog} onWorkerChange={setId}
      onDraftChange={chat.editDraft} onAddFiles={chat.addFiles} onRemoveFile={chat.removeFile} onRetryFile={chat.uploadFile}
      onSend={chat.sendDraft} onAction={chat.dispatchAction} onResetSession={chat.resetSession} onReload={() => {}} />;
  }
  const container = await render(t, <Harness />);
  await choose(container.querySelector<HTMLSelectElement>('[name="model"]')!, 'codex-other');
  await choose(container.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!, 'high');
  await typeText(container.querySelector('textarea')!, '测试咨询');
  await act(() => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  assert.equal(writes.length, 1);
  assert.equal(writes[0].model, 'codex-other');
  assert.equal(writes[0].reasoningEffort, 'high');
  assert.match(container.querySelector('.chat-message-meta')!.textContent!, /模型 codex-other/);
  await choose(container.querySelector('option[value="kimi-coder"]')!.parentElement as HTMLSelectElement, 'kimi-coder');
  assert.equal(container.querySelector<HTMLSelectElement>('[name="model"]')?.value, '');
  assert.equal(container.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')?.value, '');
});

test('算力池显示默认模型，将实时额度归属到实际查询的实例', async (t) => {
  const usage: CliUsageResponse = { fetchedAt: now, items: [{
    engine: 'codex', workerIds: ['codex-main', 'codex-backup'], quotaWorkerId: 'codex-main',
    fetchedAt: now, remainingSummary: '剩余 82%', quotaStatus: 'available',
    windows: [{ label: '五小时窗口', remainingPercent: 82, usedPercent: 18, resetsAt: null }],
    localStats: { totalRuns: 0, totalInputTokens: 0, totalCachedInputTokens: 0, totalOutputTokens: 0, lastUsedAt: null, byModel: [] },
  }] };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    tasks: [], workers: [...workers, { ...baseWorker, id: 'codex-backup' }],
  }));
  const container = await render(t, <MissionBoard revision={1} connection="connected" repoNames={new Map()}
    usage={usage} onSelectTask={() => {}} />);
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 120)));
  const [codex, kimi, backup] = container.querySelectorAll('.mission-worker');
  assert.match(codex.textContent!, /默认模型甲 \/ low/);
  assert.match(codex.textContent!, /剩余额度 82%/);
  assert.doesNotMatch(kimi.textContent!, /82%/);
  assert.doesNotMatch(backup.textContent!, /82%/);
  assert.match(backup.textContent!, /所属引擎累计 0 次调用/);
});
