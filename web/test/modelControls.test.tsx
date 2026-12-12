import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act, useState } from 'react';
import { ModelControls } from '../src/ModelControls';
import { UsagePanel } from '../src/UsagePanel';
import type { CliModelCatalog, CliModelCatalogEntry, CliUsageSummary, ModelConfig } from '../src/api';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, HTMLElement: browser.HTMLElement,
  Event: browser.Event, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
after(() => browser.happyDOM.close());

const loadedAt = '2026-08-01T10:00:00Z';
const entry: CliModelCatalogEntry = {
  engine: 'codex', workerIds: ['codex-main'], loadedAt, defaultModel: 'model-a',
  source: 'cli', supportedEfforts: ['low', 'medium', 'high'],
  models: [
    { id: 'model-a', label: '模型 A', supportedEfforts: ['medium'] },
    { id: 'model-b', label: '模型 B', supportedEfforts: ['low', 'high'] },
  ],
};
const catalog: CliModelCatalog = {
  loadedAt,
  engines: {
    codex: entry, kimi: { ...entry, engine: 'kimi', models: [] },
    agy: { ...entry, engine: 'agy', models: [] }, custom: { ...entry, engine: 'custom', models: [] },
  },
};

async function render(t: TestContext, element: React.ReactElement) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => { await act(() => root.unmount()); container.remove(); });
  await act(() => root.render(element));
  return container;
}

async function choose(field: HTMLSelectElement, value: string) {
  await act(() => {
    field.value = value;
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

test('模型候选与继承值按引擎显示，模型可切换为自定义输入', async (t) => {
  function Form() {
    const [config, setConfig] = useState<ModelConfig>({ model: '', reasoningEffort: '' });
    return <ModelControls engine="codex" catalog={catalog} inheritedModel="model-a" inheritedEffort="medium"
      {...config} onChange={setConfig} />;
  }
  const container = await render(t, <Form />);
  const model = container.querySelector<HTMLSelectElement>('select[name="model"]')!;
  const effort = container.querySelector<HTMLSelectElement>('select[name="reasoningEffort"]')!;
  assert.match(model.options[0].textContent!, /跟随工人默认（model-a）/);
  assert.match(effort.options[0].textContent!, /medium/);
  assert.deepEqual([...effort.options].map(({ value }) => value), ['', 'medium']);
  assert.equal(model.querySelector('option[value="model-b"]')?.textContent, '模型 B');
  await choose(model, 'model-b');
  assert.deepEqual([...effort.options].map(({ value }) => value), ['', 'low', 'high']);
  await choose(model, model.querySelector<HTMLOptionElement>('[data-custom]')!.value);
  const input = container.querySelector<HTMLInputElement>('input[name="model"]')!;
  assert.ok(input);
  await act(() => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, 'custom-test');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(() => container.querySelector('button')!.click());
  assert.equal(container.querySelector<HTMLSelectElement>('select[name="model"]')!.value, 'custom-test');
});

test('保留目录以外的已保存模型与推理强度', async (t) => {
  function Form() {
    const [config, setConfig] = useState<ModelConfig>({ model: 'legacy-model', reasoningEffort: 'max' });
    return <ModelControls engine="codex" catalog={catalog} {...config} mode="default-config" onChange={setConfig} />;
  }
  const container = await render(t, <Form />);
  const input = container.querySelector<HTMLInputElement>('input')!;
  assert.equal(input.value, 'legacy-model');
  assert.equal(container.querySelector<HTMLSelectElement>('select[name="reasoningEffort"]')?.value, 'max');
  await act(() => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(container.querySelector('input[name="model"]'), input);
});

test('用量页面展示真实剩余量和无接口说明，手动刷新请求最新配额', async (t) => {
  const item: CliUsageSummary = {
    engine: 'codex', workerIds: ['codex-main', 'codex-backup'], quotaWorkerId: 'codex-main', fetchedAt: loadedAt, planType: 'plus',
    quotaStatus: 'available', remainingSummary: '剩余 82%',
    windows: [{ label: '五小时窗口', usedPercent: 18, remainingPercent: 82, resetsAt: loadedAt }],
    localStats: {
      totalRuns: 2, totalInputTokens: 100, totalCachedInputTokens: 50, totalOutputTokens: 30, lastUsedAt: loadedAt,
      byModel: [{ model: 'model-a', runs: 2, inputTokens: 100, cachedInputTokens: 50, outputTokens: 30 }],
    },
  };
  const refresh: boolean[] = [];
  const container = await render(t, <UsagePanel workers={[]} loading={false} error=""
    onRefresh={(force) => refresh.push(Boolean(force))}
    usage={{ fetchedAt: loadedAt, items: [item, {
      ...item, engine: 'kimi', workerIds: [], quotaWorkerId: undefined, windows: [], quotaStatus: 'unavailable',
      remainingSummary: '当前 CLI 未提供无头剩余配额查询接口。',
    }] }} />);
  const meter = container.querySelector('[role="meter"]');
  assert.equal(meter?.getAttribute('aria-valuenow'), '82');
  assert.match(container.textContent!, /82%/);
  assert.match(container.querySelector('[aria-label="Codex"]')!.textContent!, /配额来源实例 · codex-main/);
  assert.equal(container.querySelector('.usage-window time')?.getAttribute('datetime'), loadedAt);
  const kimi = container.querySelector('[aria-label="Kimi"]')!;
  assert.match(kimi.textContent!, /未提供无头剩余配额查询接口/);
  assert.equal(kimi.querySelector('[role="meter"]'), null);
  assert.match(container.querySelector('.usage-model-table')!.textContent!, /model-a/);
  assert.equal(container.querySelector('.mission-metrics > div:last-child dd')?.textContent, '260');
  await act(() => container.querySelector<HTMLButtonElement>('button')!.click());
  assert.deepEqual(refresh, [true]);
});
