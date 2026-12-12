import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Window } from 'happy-dom';
import React, { act, type ReactElement } from 'react';
import App from '../src/App';
import type { CliModelCatalog, CliModelCatalogEntry, WorkerProfile } from '../src/api';
import { StandaloneChat } from '../src/StandaloneChat';
import type { Attachment, SendSteerInput, SendTurnInput, Session, Turn, TurnEvent, TurnSteer } from '../src/standaloneChatApi';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, HTMLElement: browser.HTMLElement, Event: browser.Event,
  ResizeObserver: browser.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true, WebSocket: class { close() {} },
});
const { createRoot } = await import('react-dom/client');
after(() => browser.happyDOM.close());

const now = '2026-12-11T00:00:00Z';
const codex: WorkerProfile = {
  id: 'codex', engine: 'codex', name: '主力 Codex', commandPath: 'codex.exe', model: 'codex-default',
  reasoningEffort: 'low', permission: 'read-only', maxConcurrency: 1, envVars: {}, extraArgs: [],
  systemPrompt: '', status: 'AVAILABLE', lastError: null,
};
const workers: WorkerProfile[] = [
  codex,
  { ...codex, id: 'kimi', engine: 'kimi', name: 'Kimi 咨询', model: 'kimi-default' },
  { ...codex, id: 'agy', engine: 'agy', name: 'Agy 咨询', model: 'gemini-high' },
  { ...codex, id: 'off', name: '停用实例', status: 'DISABLED' },
  { ...codex, id: 'custom', engine: 'custom', name: '自定义程序' },
  { ...codex, id: 'wrapper', engine: 'kimi', name: '包装脚本', commandPath: 'kimi.cmd' },
];
const entry = (engine: WorkerProfile['engine']): CliModelCatalogEntry => ({
  engine, source: 'cli', defaultModel: null, loadedAt: now, workerIds: [], supportedEfforts: ['low', 'high'],
  models: [
    { id: `${engine}-default`, label: '实例模型' },
    { id: `${engine}-alt`, label: '高强度模型', supportedEfforts: ['high'] },
    { id: 'gemini-high', label: '固定档位模型', supportedEfforts: ['high'], defaultEffort: 'high' },
  ],
});
const catalog: CliModelCatalog = {
  loadedAt: now, engines: { codex: entry('codex'), kimi: entry('kimi'), agy: entry('agy'), custom: entry('custom') },
};
const session = (id: string, workerId = 'codex'): Session => ({ id, workerId, createdAt: now, updatedAt: now });
const makeTurn = (sessionId: string, id: string, input: SendTurnInput, attachments: Attachment[] = []): Turn => ({
  ...input, id, sessionId, attachments, status: 'queued', finalText: null, publicError: null, truncated: false,
  lastSeq: 1, createdAt: now, startedAt: null, finishedAt: null,
});
const page = <T,>(...items: T[]) => ({ items, nextCursor: null });

async function render(t: TestContext, element: ReactElement) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
    browser.sessionStorage.clear();
  });
  await act(() => root.render(element));
  return container;
}

function button(container: ParentNode, text: string) {
  const found = Array.from(container.querySelectorAll('button')).find((node) => node.textContent?.trim() === text);
  assert.ok(found, `找不到按钮 ${text}`);
  return found;
}

async function click(container: ParentNode, text: string) {
  await act(() => button(container, text).click());
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(() => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
}

async function typeMessage(container: ParentNode, text: string) {
  const input = container.querySelector('textarea[aria-label="聊天消息"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pressEnter(container: ParentNode, options: KeyboardEventInit = {}, keyCode?: number) {
  const input = container.querySelector('textarea[aria-label="聊天消息"]')!;
  const event = new browser.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
  if (keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: keyCode });
  await act(() => input.dispatchEvent(event));
  return event.defaultPrevented;
}

function eventStream(signal: AbortSignal) {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    output.close();
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) { output = controller; },
    cancel() { closed = true; },
  });
  signal.addEventListener('abort', close, { once: true });
  return {
    signal,
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
    emit(event: TurnEvent) {
      const record = new TextEncoder().encode(`id: ${event.seq}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`);
      output.enqueue(record.slice(0, record.length - 3));
      output.enqueue(record.slice(record.length - 3));
    },
    close,
  };
}

test('顶栏第四项独立于任务，切换 CLI 创建新会话并应用模型限制与 Kimi 信任', async (t) => {
  const created: Session[] = [];
  const writes: SendTurnInput[] = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const pathname = String(url).split('?')[0];
    if (pathname === '/api/workers') return Response.json(workers);
    if (pathname === '/api/cli/models') return Response.json(catalog);
    if (pathname === '/api/cli/usage') return Response.json({ items: [], fetchedAt: now });
    if (pathname === '/api/overview') return Response.json({ workers, tasks: [] });
    if (pathname === '/api/repos') return Response.json([]);
    if (pathname === '/api/chatSessions') {
      if (init?.method !== 'POST') return Response.json(page(...created));
      const item = session(String(created.length + 1), JSON.parse(init.body).workerId);
      created.unshift(item);
      return Response.json(item);
    }
    const match = /^\/api\/chatSessions\/([^/]+)(\/turns)?$/.exec(pathname);
    if (match) {
      const current = created.find(({ id }) => id === match[1])!;
      if (!match[2]) return Response.json({ session: current, turns: page() });
      const input = JSON.parse(init.body) as SendTurnInput;
      writes.push(input);
      return Response.json(makeTurn(current.id, 'kimi-turn', input));
    }
    if (pathname.endsWith('/events')) return eventStream(init.signal).response;
    return Response.json({ items: [], groups: [], tasks: [] });
  });
  const container = await render(t, <App />);
  const nav = container.querySelector('nav[aria-label="主视图"]')!;
  assert.deepEqual(Array.from(nav.querySelectorAll('button'), (node) => node.textContent?.trim()),
    ['总看板', '任务工作台', '模型用量', '聊天窗口']);
  await click(nav, '聊天窗口');
  const chatView = container.querySelector<HTMLElement>('main[aria-label="聊天窗口"]')!;
  assert.equal(chatView.hidden, false);
  await click(chatView, '新建会话');
  const cli = chatView.querySelector<HTMLSelectElement>('.sc-worker select')!;
  assert.equal(cli.value, 'codex');
  assert.match(cli.querySelector('option[value="off"]:disabled')!.textContent!, /已禁用/);
  assert.match(cli.querySelector('option[value="custom"]:disabled')!.textContent!, /不支持独立聊天/);
  assert.match(cli.querySelector('option[value="wrapper"]:disabled')!.textContent!, /可直接执行/);
  let model = chatView.querySelector<HTMLSelectElement>('[name="model"]')!;
  assert.match(model.options[0].textContent!, /codex-default/);
  await choose(model, 'codex-alt');
  let effort = chatView.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!;
  assert.equal(effort.querySelector('option[value="low"]'), null);
  assert.equal(effort.options[0].disabled, true);
  await typeMessage(chatView, '准备提问');
  assert.equal(button(chatView, '发送').disabled, true);
  await choose(effort, 'high');
  assert.equal(button(chatView, '发送').disabled, false);
  await choose(cli, 'agy');
  assert.equal(created.length, 2);
  effort = chatView.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!;
  assert.equal(effort.disabled, true);
  assert.match(effort.textContent!, /固定档位.*high/);
  await choose(cli, 'kimi');
  assert.equal(created.length, 3);
  model = chatView.querySelector<HTMLSelectElement>('[name="model"]')!;
  assert.match(model.options[0].textContent!, /kimi-default/);
  await typeMessage(chatView, '确认前不能发送');
  assert.match(chatView.querySelector('.sc-trust')!.textContent!, /本机账号权限/);
  assert.equal(button(chatView, '发送').disabled, true);
  await act(() => chatView.querySelector<HTMLInputElement>('.sc-trust input')!.click());
  await choose(model, 'kimi-alt');
  await choose(chatView.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!, 'high');
  await click(chatView, '发送');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kimiLocalTrustConfirmed, true);
  assert.equal(writes[0].model, 'kimi-alt');
  assert.equal(writes[0].reasoningEffort, 'high');
  await click(nav, '任务工作台');
  assert.equal(chatView.hidden, true);
  assert.equal(container.querySelector<HTMLElement>('main[aria-label="任务工作台"]')!.hidden, false);
});

test('二进制多附件上传、失败重试与移除，纯附件请求结果不确定时原样重发', async (t) => {
  const current = session('A');
  const uploads: File[] = [];
  const attempts: SendTurnInput[] = [];
  const removed: string[] = [];
  const attachments: Attachment[] = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url);
    if (path === '/api/chatSessions') return Response.json(page(current));
    if (path === '/api/chatSessions/A') return Response.json({ session: current, turns: page() });
    if (path === '/api/chatSessions/A/attachments') {
      const file = init.body as File;
      uploads.push(file);
      assert.equal(init.headers.get('content-type'), 'application/octet-stream');
      assert.equal(init.headers.get('x-attachment-filename'), encodeURIComponent(file.name));
      if (file.name === '图片.png' && uploads.filter((item) => item.name === file.name).length === 1) {
        return Response.json({ error: '模拟上传失败' }, { status: 503 });
      }
      const item = { id: String(uploads.length), sessionId: 'A', turnId: null,
        filename: file.name, mimeType: file.type, size: file.size, createdAt: now };
      attachments.push(item);
      return Response.json(item);
    }
    if (init?.method === 'DELETE') {
      removed.push(path);
      return Response.json({ ok: true });
    }
    if (path.endsWith('/turns')) {
      const input = JSON.parse(init.body) as SendTurnInput;
      attempts.push(input);
      if (attempts.length === 1) throw new TypeError('模拟丢失响应');
      return Response.json(makeTurn('A', 'T', input, attachments.filter(({ id }) => input.attachmentIds.includes(id))));
    }
    return eventStream(init.signal).response;
  });
  const container = await render(t, <StandaloneChat active workers={workers} catalog={catalog} />);
  await act(() => container.querySelector<HTMLButtonElement>('.sc-session')!.click());
  const form = container.querySelector('form')!;
  const image = new browser.File([new Uint8Array([137, 80, 78, 71])], '图片.png', { type: 'image/png' });
  const extra = new browser.File(['验收用'], '临时.txt', { type: 'text/plain' });
  await act(() => {
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files: [image, extra] } });
    form.dispatchEvent(event);
  });
  assert.deepEqual(uploads, [image, extra]);
  assert.match(form.textContent!, /模拟上传失败/);
  assert.equal(button(form, '发送').disabled, true);
  await click(form, '重试上传');
  assert.equal(uploads[2], image);
  assert.equal(form.querySelector('img')?.getAttribute('src'), '/api/chatSessions/A/attachments/3/preview');
  assert.equal(form.querySelector('a[download="图片.png"]')?.getAttribute('href'), '/api/chatSessions/A/attachments/3');
  await act(() => form.querySelector<HTMLButtonElement>('button[aria-label="移除 临时.txt"]')!.click());
  assert.deepEqual(removed, ['/api/chatSessions/A/attachments/2']);
  await click(form, '发送');
  assert.match(form.textContent!, /发送结果未确认/);
  assert.ok(form.querySelector('a[download="图片.png"]'));
  await click(form, '重试发送');
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(attempts[1].message, '');
  assert.deepEqual(attempts[1].attachmentIds, ['3']);
  assert.equal(form.querySelector('.sc-draft-files'), null);
  assert.ok(container.querySelector('.sc-turn a[download="图片.png"]'));
});

test('SSE 正文与公开进度按序补读，切会话隔离，终态校准并可停止后续轮次', async (t) => {
  const a = session('A');
  const b = session('B');
  let first = makeTurn('A', 'T1', { requestId: 'R', message: '原始提问', attachmentIds: [] });
  let second: Turn;
  const opened: Array<ReturnType<typeof eventStream> & { url: string }> = [];
  const stopped: string[] = [];
  const delta = (seq: number, text: string, sessionId = 'A'): TurnEvent =>
    ({ sessionId, turnId: 'T1', seq, kind: 'assistantDelta', data: { text } });
  const done: TurnEvent = { sessionId: 'A', turnId: 'T1', seq: 6, kind: 'done',
    data: { status: 'completed', finalText: '校准终稿', publicError: null, truncated: false } };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url);
    if (path === '/api/chatSessions') return Response.json(page(a, b));
    if (path === '/api/chatSessions/A') return Response.json({ session: a, turns: page(first) });
    if (path === '/api/chatSessions/B') return Response.json({ session: b, turns: page() });
    if (path.endsWith('/turns')) {
      second = makeTurn('A', 'T2', JSON.parse(init.body));
      return Response.json(second);
    }
    if (path.endsWith('/stop')) {
      stopped.push(path);
      return Response.json({ ...second, status: 'cancelled', publicError: '聊天已取消。', lastSeq: 2, finishedAt: now });
    }
    const stream = { ...eventStream(init.signal), url: path };
    opened.push(stream);
    return stream.response;
  });
  const container = await render(t, <StandaloneChat active workers={workers} catalog={catalog} />);
  const rows = () => container.querySelectorAll<HTMLButtonElement>('.sc-session');
  await act(() => rows()[0].click());
  const timeline = container.querySelector<HTMLDivElement>('.sc-timeline')!;
  const text = () => timeline.textContent!;
  assert.match(text(), /排队中/);
  await act(() => {
    opened[0].emit({ sessionId: 'A', turnId: 'T1', seq: 1, kind: 'state', data: { status: 'queued' } });
    opened[0].emit({ sessionId: 'A', turnId: 'T1', seq: 2, kind: 'state', data: { status: 'running' } });
    opened[0].emit(delta(3, '增量 <img src=x>'));
    opened[0].emit(delta(3, '重复内容'));
    opened[0].emit(delta(4, '其他会话内容', 'B'));
  });
  assert.match(text(), /运行中.*增量 <img src=x>/);
  assert.doesNotMatch(text(), /重复内容|其他会话内容/);
  assert.equal(timeline.querySelector('img'), null);
  Object.defineProperties(timeline, { scrollHeight: { value: 800 }, clientHeight: { value: 200 } });
  await act(() => { timeline.scrollTop = 80; timeline.dispatchEvent(new Event('scroll')); opened[0].close(); });
  assert.match(container.textContent!, /正在补读/);
  await act(() => delay(450));
  assert.equal(opened[1].url, '/api/chatSessions/A/turns/T1/events?after=3');
  await act(() => {
    opened[1].emit({ sessionId: 'A', turnId: 'T1', seq: 4, kind: 'progress', data: { message: '正在读取附件' } });
    opened[1].emit({ sessionId: 'A', turnId: 'T1', seq: 5, kind: 'diagnostic', data: { message: 'CLI 发出运行警告。' } });
  });
  assert.equal(timeline.scrollTop, 80);
  assert.match(text(), /正在读取附件.*运行警告/);
  await act(() => rows()[1].click());
  assert.equal(opened[1].signal.aborted, true);
  assert.doesNotMatch(container.textContent!, /原始提问|运行警告/);
  first = { ...first, status: 'completed', lastSeq: 6, finalText: '从快照恢复', finishedAt: now };
  await act(() => rows()[0].click());
  const restored = container.querySelector('.sc-timeline')!;
  assert.match(restored.textContent!, /从快照恢复/);
  assert.match(opened[2].url, /after=0$/);
  await act(() => {
    opened[2].emit({ sessionId: 'A', turnId: 'T1', seq: 1, kind: 'state', data: { status: 'queued' } });
    opened[2].emit({ sessionId: 'A', turnId: 'T1', seq: 2, kind: 'state', data: { status: 'running' } });
    opened[2].emit(delta(3, '历史中间稿'));
    opened[2].emit(delta(4, '补读正文'));
    opened[2].emit(delta(5, '再补读'));
    opened[2].emit(done);
  });
  assert.match(restored.textContent!, /校准终稿/);
  assert.doesNotMatch(restored.textContent!, /历史中间稿/);
  await typeMessage(container, '追问');
  await click(container, '发送');
  assert.match(opened[3].url, /T2\/events\?after=0$/);
  await click(container, '停止');
  assert.deepEqual(stopped, ['/api/chatSessions/A/turns/T2/stop']);
  assert.match(restored.textContent!, /追问.*已停止.*聊天已取消/);
});

function mockDelivery(t: TestContext, existing: Turn | null = null, replyToSteer?: (input: SendSteerInput) => Response) {
  const current = session('A');
  const turns = new Map(existing ? [[existing.id, existing]] : []);
  const queued: SendTurnInput[] = [];
  const appended: SendSteerInput[] = [];
  const streams = new Map<string, ReturnType<typeof eventStream>>();
  const stopped: string[] = [];
  const attachment: Attachment = { id: 'F1', sessionId: 'A', turnId: null, filename: '补充.txt',
    mimeType: 'text/plain', size: 8, createdAt: now };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url);
    if (path === '/api/chatSessions') return Response.json(page(current));
    if (path === '/api/chatSessions/A') return Response.json({ session: current, turns: page(...[...turns.values()].reverse()) });
    if (path === '/api/chatSessions/A/attachments' && init?.method === 'POST') return Response.json(attachment);
    if (path === '/api/chatSessions/A/turns' && init?.method === 'POST') {
      const input = JSON.parse(init.body) as SendTurnInput;
      queued.push(input);
      const id = `T${turns.size + 1}`;
      const turn = makeTurn('A', id, input);
      turns.set(id, turn);
      return Response.json(turn);
    }
    const match = /^\/api\/chatSessions\/A\/turns\/([^/]+)\/(events\?after=0|stop|steers)$/.exec(path);
    assert.ok(match, `意外请求 ${path}`);
    const [, id, action] = match;
    if (action === 'events?after=0') {
      const stream = eventStream(init.signal);
      streams.set(id, stream);
      return stream.response;
    }
    assert.equal(init?.method, 'POST');
    if (action === 'stop') {
      stopped.push(id);
      return Response.json({ ...turns.get(id), status: 'cancelled', finishedAt: now });
    }
    assert.equal(id, 'T1');
    const input = JSON.parse(init.body) as SendSteerInput;
    appended.push(input);
    if (replyToSteer) return replyToSteer(input);
    const receipt: TurnSteer = { id: `S${appended.length}`, requestId: input.requestId, sessionId: 'A', turnId: id,
      message: input.message, attachments: input.attachmentIds.length ? [{ ...attachment, turnId: id }] : [],
      status: appended.length === 1 ? 'accepted' : 'unknown', publicError: null, createdAt: now, updatedAt: now };
    return Response.json(receipt);
  });
  return { queued, appended, streams, stopped };
}

async function openConversation(t: TestContext) {
  const container = await render(t, <StandaloneChat active workers={workers} catalog={catalog} />);
  await act(() => container.querySelector<HTMLButtonElement>('.sc-session')!.click());
  return container;
}

function firstRunningTurn() {
  return { ...makeTurn('A', 'T1', { requestId: 'R1', message: '第一轮', attachmentIds: [] }),
    status: 'running' as const, startedAt: now, steerCapability: 'starting' as const };
}

test('聊天窗口回车发送，组合输入和修饰键保持默认行为', async (t) => {
  const { queued } = mockDelivery(t);
  const container = await openConversation(t);
  await typeMessage(container, '键盘消息');
  assert.match(container.querySelector('textarea')!.placeholder, /Enter 发送，Shift\+Enter 换行/);
  assert.equal(await pressEnter(container, { shiftKey: true }), false);
  assert.equal(await pressEnter(container, { isComposing: true }), false);
  assert.equal(await pressEnter(container, {}, 229), false);
  assert.equal(await pressEnter(container, { ctrlKey: true }), false);
  assert.equal(await pressEnter(container, { altKey: true }), false);
  assert.equal(await pressEnter(container, { metaKey: true }), false);
  assert.deepEqual(queued, []);
  assert.equal(await pressEnter(container), true);
  assert.deepEqual(queued.map(({ message }) => message), ['键盘消息']);
});

test('运行时可点击或回车排队，单独取消待发轮次并在本轮结束后接管下一条 SSE', async (t) => {
  const { queued, streams, stopped } = mockDelivery(t, firstRunningTurn());
  const container = await openConversation(t);
  assert.equal(button(container, '追加到本轮').disabled, true);
  assert.match(container.textContent!, /等待 CLI 轮次就绪/);
  await typeMessage(container, '第二轮');
  await click(container, '排队发送');
  await typeMessage(container, '第三轮');
  await pressEnter(container);
  assert.deepEqual(queued.map(({ message }) => message), ['第二轮', '第三轮']);
  assert.deepEqual([...streams.keys()], ['T1']);
  const [, secondCard, thirdCard] = container.querySelectorAll('.sc-turn');
  assert.match(secondCard.textContent!, /第二轮.*排队中 · 第 1 位/);
  assert.match(thirdCard.textContent!, /第三轮.*排队中 · 第 2 位/);
  await click(thirdCard, '取消排队');
  assert.deepEqual(stopped, ['T3']);
  assert.match(thirdCard.textContent!, /已停止/);
  await act(() => streams.get('T1')!.emit({ sessionId: 'A', turnId: 'T1', seq: 1, kind: 'done',
    data: { status: 'completed', finalText: '第一轮终稿', publicError: null, truncated: false } }));
  assert.deepEqual([...streams.keys()], ['T1', 'T2']);
  assert.equal(streams.get('T1')!.signal.aborted, true);
  await act(() => {
    streams.get('T2')!.emit({ sessionId: 'A', turnId: 'T2', seq: 1, kind: 'state', data: { status: 'queued' } });
    streams.get('T2')!.emit({ sessionId: 'A', turnId: 'T2', seq: 2, kind: 'state', data: { status: 'running', steer: 'ready' } });
    streams.get('T2')!.emit({ sessionId: 'A', turnId: 'T2', seq: 3, kind: 'assistantDelta', data: { text: '第二轮回复' } });
  });
  assert.match(secondCard.textContent!, /运行中.*第二轮回复/);
  assert.doesNotMatch(secondCard.textContent!, /取消排队/);
});

test('独立聊天可点击或回车追加，回执与附件留在本轮，能力变化时回车回落为排队', async (t) => {
  const { streams, appended, queued } = mockDelivery(t, firstRunningTurn());
  const container = await openConversation(t);
  const textarea = container.querySelector('textarea')!;
  const prefs = container.querySelector<HTMLSelectElement>('.sc-enter-mode')!;
  const state = (seq: number, steer: 'ready' | 'queue_only') => act(() => streams.get('T1')!.emit({
    sessionId: 'A', turnId: 'T1', seq, kind: 'state', data: { status: 'running', steer },
  }));
  await state(1, 'ready');
  await typeMessage(container, '点击追加');
  assert.equal(prefs.disabled, false);
  assert.equal(prefs.value, 'queue');
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: {
    files: [new browser.File(['补充'], '补充.txt', { type: 'text/plain' })], getData: () => '',
  } });
  await act(() => textarea.dispatchEvent(paste));
  await click(container, '追加到本轮');
  assert.equal(textarea.value, '');
  assert.deepEqual(appended.map(({ message, attachmentIds }) => [message, attachmentIds]), [['点击追加', ['F1']]]);
  const steers = container.querySelector('.sc-turn .sc-steers')!;
  assert.match(steers.textContent!, /本轮追加.*点击追加.*已交给 CLI/);
  assert.ok(steers.querySelector('a[download="补充.txt"]'));
  await typeMessage(container, '回车追加');
  await choose(prefs, 'steer');
  await pressEnter(container);
  assert.deepEqual(appended.map(({ message }) => message), ['点击追加', '回车追加']);
  assert.match(steers.textContent!, /回车追加.*送达待确认/);
  assert.equal(container.querySelectorAll('.sc-turn').length, 1);
  await state(2, 'queue_only');
  await typeMessage(container, '能力变化后排队');
  assert.equal(button(container, '追加到本轮').disabled, true);
  assert.equal(prefs.value, 'queue');
  assert.match(container.textContent!, /当前 CLI 仅支持排队发送/);
  await pressEnter(container);
  assert.deepEqual(queued.map(({ message }) => message), ['能力变化后排队']);
  assert.equal(appended.length, 2);
});

test('追加冲突保留草稿，CLI 拒绝的回执入本轮并要求重新上传已消费附件', async (t) => {
  let attempt = 0;
  mockDelivery(t, { ...firstRunningTurn(), steerCapability: 'ready' }, (input) => {
    if (++attempt === 1) return Response.json({ code: 'TURN_NOT_READY', error: '当前 CLI 轮次尚未就绪' }, { status: 409 });
    const receipt: TurnSteer = { id: 'S1', requestId: input.requestId, sessionId: 'A', turnId: 'T1',
      message: input.message, attachments: [], status: 'rejected', publicError: 'CLI 拒绝了追加', createdAt: now, updatedAt: now };
    return Response.json({ ...receipt, code: 'STEER_REJECTED', error: receipt.publicError }, { status: 409 });
  });
  const container = await openConversation(t);
  const textarea = container.querySelector('textarea')!;
  await typeMessage(container, '保留的文字');
  const drop = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: { files: [new browser.File(['补充'], '补充.txt')] } });
  await act(() => container.querySelector('form')!.dispatchEvent(drop));
  await click(container, '追加到本轮');
  assert.equal(textarea.value, '保留的文字');
  assert.match(container.querySelector('[role="alert"]')!.textContent!, /追加失败：当前 CLI 轮次尚未就绪/);
  assert.equal(button(container, '追加到本轮').disabled, false);
  await click(container, '追加到本轮');
  assert.equal(textarea.value, '保留的文字');
  assert.match(container.querySelector('.sc-steers')!.textContent!, /追加失败：CLI 拒绝了追加/);
  assert.match(container.querySelector('.sc-draft-files')!.textContent!, /请重新上传后再发送/);
  assert.equal(button(container, '追加到本轮').disabled, true);
  assert.equal(button(container, '排队发送').disabled, true);
});
