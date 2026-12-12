import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act, useState, type ComponentProps } from 'react';
import { TaskChat } from '../src/TaskChat';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, HTMLElement: browser.HTMLElement, Event: browser.Event,
  ResizeObserver: browser.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
after(() => browser.happyDOM.close());

type Props = ComponentProps<typeof TaskChat>;
type ActiveTurn = NonNullable<Props['thread']['activeTurn']>;
const running: ActiveTurn = {
  turnId: 'T1', messageId: 1, requestId: 'R1', workerId: '主控', subtaskId: null, delivery: 'queue',
  status: 'running', version: 1, steer: 'ready', partialText: '',
};

async function render(t: TestContext, activeTurn: ActiveTurn | null = null) {
  const sends: Parameters<Props['onSend']>[] = [];
  const actions: Parameters<Props['onAction']>[] = [];
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => { await act(() => root.unmount()); container.remove(); });

  function Harness({ live }: { live: ActiveTurn | null }) {
    const [draft, setDraft] = useState('');
    const thread: Props['thread'] = {
      messages: [], activeTurn: live, queue: [], synced: true, historyLoaded: true, historyError: '',
      draft, draftVersion: 0, draftFiles: [], sending: null, pendingReceipt: null, deliveryFeedback: null,
      pendingAction: null, actionFeedback: {}, chatSessions: [], chatSessionsError: '', resettingSession: false,
      resetSessionError: null,
    };
    return <TaskChat active busy={Boolean(live)} connection="connected" taskStatus="PENDING_APPROVAL" thread={thread}
      workers={[]} workerId="主控" subtasks={[{ id: '子任务甲', title: '实现', workerId: '工人甲', status: 'DONE', sessionId: null }]}
      onWorkerChange={() => {}} onDraftChange={setDraft} onAddFiles={() => {}} onRemoveFile={() => {}}
      onRetryFile={async () => {}} onSend={(...args) => { sends.push(args); setDraft(''); }}
      onAction={async (...args) => { actions.push(args); return true; }} onResetSession={async () => {}} onReload={() => {}} />;
  }
  const setLive = (live: ActiveTurn | null) => act(() => root.render(<Harness live={live} />));
  await setLive(activeTurn);
  return { container, sends, actions, setLive, textarea: container.querySelector('textarea')! };
}

async function input(textarea: HTMLTextAreaElement, value: string) {
  await act(() => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(() => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
}

async function enter(textarea: HTMLTextAreaElement, options: KeyboardEventInit = {}, keyCode?: number) {
  const event = new browser.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
  if (keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: keyCode });
  await act(async () => { textarea.dispatchEvent(event); });
  return event.defaultPrevented;
}

test('监工咨询默认回车排队，Shift+Enter 和输入法确认保留默认行为', async (t) => {
  const { textarea, sends } = await render(t, running);
  await input(textarea, '请检查当前任务');
  assert.match(textarea.placeholder, /Enter 发送，Shift\+Enter 换行/);
  assert.equal(await enter(textarea, { shiftKey: true }), false);
  assert.equal(await enter(textarea, { isComposing: true }), false);
  assert.equal(await enter(textarea, {}, 229), false);
  assert.equal(await enter(textarea, { ctrlKey: true }), false);
  assert.equal(await enter(textarea, { altKey: true }), false);
  assert.equal(await enter(textarea, { metaKey: true }), false);
  assert.deepEqual(sends, []);
  assert.equal(await enter(textarea), true);
  assert.deepEqual(sends, [['queue', '主控', { model: '', reasoningEffort: '' }]]);
});

test('监工可切换回车追加，CLI 只支持排队时回落到排队发送', async (t) => {
  const { container, textarea, sends, setLive } = await render(t, running);
  await input(textarea, '补充条件');
  const select = container.querySelector<HTMLSelectElement>('.chat-enter-mode')!;
  assert.equal(select.disabled, false);
  assert.equal(select.value, 'queue');
  await choose(select, 'steer');
  assert.equal(await enter(textarea), true);
  assert.deepEqual(sends, [['steer', '主控']]);
  await setLive({ ...running, steer: 'queue_only' });
  await input(textarea, '下一轮咨询');
  assert.equal(select.value, 'queue');
  assert.equal(select.disabled, true);
  assert.match(container.textContent!, /当前 CLI 仅支持排队发送/);
  await enter(textarea);
  assert.deepEqual(sends[1], ['queue', '主控', { model: '', reasoningEffort: '' }]);
});

test('返工指令回车通过表单提交，未指定子任务时不提交', async (t) => {
  const { container, textarea, actions, sends } = await render(t);
  await choose(container.querySelector('option[value="direct"]')!.parentElement as HTMLSelectElement, 'direct');
  await input(textarea, '  修正校验逻辑  ');
  await enter(textarea);
  assert.deepEqual(actions, []);
  await choose(container.querySelector('option[value="子任务甲"]')!.parentElement as HTMLSelectElement, '子任务甲');
  assert.equal(await enter(textarea, { shiftKey: true }), false);
  assert.equal(await enter(textarea, { isComposing: true }), false);
  assert.deepEqual(actions, []);
  assert.equal(await enter(textarea), true);
  assert.deepEqual(actions, [[{
    type: 'rework_subtask', subtaskId: '子任务甲', instruction: '修正校验逻辑', sessionMode: 'fresh',
  }, 'direct']]);
  assert.equal(textarea.value, '');
  assert.deepEqual(sends, []);
});
