import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import type { TaskMessage, TaskRecord } from '../src/api';

const browser = new Window({ url: 'http://localhost/' });

class TestSocket {
  static current: TestSocket;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;

  constructor() {
    TestSocket.current = this;
  }

  close() {}
}

// React 在首次加载时检查 DOM 能力，先准备浏览器环境再载入渲染器。
Object.assign(globalThis, {
  window: browser,
  document: browser.document,
  HTMLElement: browser.HTMLElement,
  Node: browser.Node,
  Event: browser.Event,
  ResizeObserver: browser.ResizeObserver,
  WebSocket: TestSocket,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
const { default: App } = await import('../src/App');
after(() => browser.happyDOM.close());

function makeTask(id: string, proposalVersion: number): TaskRecord {
  return {
    id, repoId: 'repo', title: `任务${id}`, requirement: '需求', architectDriver: 'codex',
    status: 'PENDING_APPROVAL', proposalMarkdown: `方案${id}`, proposalVersion,
    approvalComment: '', integrationBranch: null, mergeCommit: null, summaryReport: '',
    siyuanNotebookId: null, siyuanBaseUrl: null, updatedAt: '2026-01-01T00:00:00Z',
  };
}

function detail(task: TaskRecord) {
  return {
    task,
    subtasks: task.status === 'NEW' ? [] : [{
      id: `${task.id}-S1`, wave: 1, title: '实现', prompt: '修改源码', ownedPaths: ['src'],
      workerId: 'coder', status: 'PENDING', sessionId: null, diffText: '', lastOutput: '', errorMessage: null,
    }],
    logs: [],
  };
}

class TestApi {
  tasks = [makeTask('A', 2), makeTask('B', 8)];
  workers = ['codex', 'kimi'].map((engine, index) => ({
    id: index ? 'backup' : 'coder', name: engine, engine, status: 'AVAILABLE', permission: 'workspace-write',
    maxConcurrency: 1, commandPath: '', model: '', reasoningEffort: '', extraArgs: [], envVars: {}, systemPrompt: '',
  }));
  history: TaskMessage[] = [];
  writes: { path: string; method: string; body: unknown }[] = [];
  writeHeaders: Headers[] = [];
  reads: string[] = [];
  delayed = new Map<string, Promise<Response>>();

  delay(path: string) {
    let finish!: (reply: Response) => void;
    this.delayed.set(path, new Promise<Response>((resolve) => { finish = resolve; }));
    return (body: unknown, status = 200) => finish(Response.json(body, { status }));
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname: path, search } = new URL(String(input), 'http://localhost/');
    const method = init?.method ?? 'GET';
    if (method === 'GET') this.reads.push(path + search);
    else {
      this.writes.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      this.writeHeaders.push(new Headers(init?.headers));
    }
    const delayed = this.delayed.get(path);
    if (delayed) {
      this.delayed.delete(path);
      return delayed;
    }
    if (method !== 'GET') return Response.json({ ok: true });
    if (path === '/api/repos') return Response.json([{ id: 'repo', name: '测试仓库' }]);
    if (path === '/api/workers') return Response.json(this.workers);
    if (path === '/api/settings') return Response.json({});
    if (path === '/api/cli/usage') return Response.json({ fetchedAt: this.tasks[0].updatedAt, items: [] });
    if (path === '/api/cli/models') return Response.json({ engines: Object.fromEntries(this.workers.map(({ engine, id }) => [
      engine, { engine, workerIds: [id], models: [{ id: engine + '-new', label: '候选模型' }], supportedEfforts: ['low', 'high'] },
    ])) });
    if (path === '/api/overview') return Response.json({ workers: [], tasks: [] });
    if (path === '/api/siyuan/groups') return Response.json({ baseUrl: '', groups: [] });
    if (path === '/api/tasks') return Response.json(this.tasks);
    const task = this.tasks.find(({ id }) => path === `/api/tasks/${id}`);
    if (task) return Response.json(detail(task));
    if (path.endsWith('/messages')) return Response.json(this.history.filter(({ taskId }) => path === `/api/tasks/${taskId}/messages`));
    if (path.endsWith('/chat')) return Response.json({
      taskId: path.split('/')[3], streamId: '对话', seq: 0, activeTurn: null, queue: [],
    });
    if (path.endsWith('/siyuan/document')) return Response.json(null);
    if (/\/(attachments|chat-sessions|logs)$/.test(path)) return Response.json([]);
    throw new Error(`未模拟的页面请求 ${method} ${path}`);
  };
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((item) => item.textContent?.includes(label));
  assert.ok(found, `未找到按钮「${label}」`);
  return found;
}

function opinion() {
  const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="审批意见"]');
  assert.ok(box, '未找到当前任务的审批面板');
  return box;
}

async function click(label: string, scope?: ParentNode) {
  await act(() => button(label, scope).click());
}

async function choose(select: HTMLSelectElement, value: string) {
  assert.ok([...select.options].some((item) => item.value === value), `未找到选项「${value}」`);
  await act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function enterOpinion(text: string) {
  const box = opinion();
  await act(() => {
    // 用原生 setter 模拟用户输入，让 React 的受控输入监听收到值变化。
    const setValue = Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!;
    setValue.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function taskUpdated(taskId: string) {
  await act(() => TestSocket.current.onmessage!({
    data: JSON.stringify({ type: 'task_updated', payload: { taskId } }),
  }));
}

async function workbench(t: TestContext, api = new TestApi(), strict = false) {
  t.mock.method(globalThis, 'fetch', api.fetch);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  await act(() => root.render(strict ? <React.StrictMode><App /></React.StrictMode> : <App />));
  await click('任务工作台');
  assert.equal(document.querySelector('#work-title')?.textContent, 'A · 任务A');
  return api;
}

test('严格模式下切换设置和用量页、刷新配额和重连均不重复加载模型目录', async (t) => {
  const { reads } = await workbench(t, new TestApi(), true);
  await click('设置');
  await click('关闭', document.querySelector('.settings-drawer')!);
  await click('模型用量');
  await click('刷新剩余用量');
  assert.ok(reads.includes('/api/cli/usage?refresh=1'));
  await click('总看板');
  await act(() => { TestSocket.current.onopen?.(); TestSocket.current.onopen?.(); });
  assert.equal(reads.filter((path) => path === '/api/cli/models').length, 1);
});

test('切换规划工人后按新引擎选择并提交本次模型和强度', async (t) => {
  const api = new TestApi();
  api.tasks[0].status = 'NEW';
  await workbench(t, api);
  const form = document.querySelector('.plan-actions')!;
  await choose(form.querySelector<HTMLSelectElement>('[aria-label="规划 CLI"]')!, 'backup');
  await choose(form.querySelector<HTMLSelectElement>('[name="model"]')!, 'kimi-new');
  await choose(form.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!, 'low');
  await click('生成方案', form);
  assert.deepEqual(api.writes, [{ method: 'POST', path: '/api/tasks/A/plan', body: {
    workerId: 'backup', model: 'kimi-new', reasoningEffort: 'low',
  } }]);
});

for (const status of ['PENDING_APPROVAL', 'PAUSED_ATTENTION']) {
  test(`${status} 下修改子任务模型和强度，仅待审时提交所见版本`, async (t) => {
    const api = new TestApi();
    api.tasks[0].status = status;
    await workbench(t, api);
    const bar = document.querySelector('.subtask-model-bar')!;
    await click('调整模型', bar);
    await choose(bar.querySelector<HTMLSelectElement>('[name="model"]')!, 'codex-new');
    await choose(bar.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!, 'high');
    await click('保存模型设置', bar);
    assert.deepEqual(api.writes, [{ method: 'PATCH', path: '/api/subtasks/A-S1', body: {
      model: 'codex-new', reasoningEffort: 'high', ...(status === 'PENDING_APPROVAL' && { proposalVersion: 2 }),
    } }]);
  });
}

test('未配置验收命令时展示目标和路径重叠，批准必须显式确认且只对所见版本生效', async (t) => {
  const api = new TestApi();
  api.tasks[0].approvalSnapshot = {
    targetBranch: 'release', targetSha: 'abc'.repeat(13) + '0', attachmentCount: 2,
    verifyCommand: '', overlaps: ['两项授权范围重叠'],
  };
  await workbench(t, api);
  assert.match(document.body.textContent!, /release/);
  assert.match(document.body.textContent!, /两项授权范围重叠/);
  assert.equal(button('批准方案').disabled, true);
  assert.equal(button('打回修改').disabled, false);
  const checkbox = () => document.querySelector<HTMLInputElement>('.approval-snapshot input')!;
  await act(() => checkbox().click());
  assert.equal(button('批准方案').disabled, false);
  api.tasks[0].proposalVersion++;
  await taskUpdated('A');
  assert.equal(button('批准方案').disabled, true);
  await act(() => checkbox().click());
  await click('批准方案');
  assert.deepEqual(api.writes[0].body, { comment: '', proposalVersion: 3, allowUnverified: true });
});

test('候选复审未通过时单独展示拒绝原因、文件树和实际命令退出码', async (t) => {
  const api = new TestApi();
  api.tasks[0].status = 'PAUSED_ATTENTION';
  api.tasks[0].summaryReport = '本轮验收暂停';
  const initial = detail(api.tasks[0]);
  api.delayed.set('/api/tasks/A', Promise.resolve(Response.json({
    ...initial,
    subtasks: [{ ...initial.subtasks[0], ownedPaths: [], status: 'DONE', kind: 'review',
      verdict: 'REJECT', checkedTree: 'abc123', reviewSummary: '未覆盖暂停流程' }],
    verification: { candidateSha: 'bca987', tree: '原候选', result: 'failed', verifyCommand: 'npm test',
      exitCode: 3, summary: '模拟命令失败', createdAt: '2026-01-01T00:00:00Z' },
  })));
  await workbench(t, api);
  assert.match(document.body.textContent!, /候选未通过/);
  await click('Diff 与验收');
  const page = document.body.textContent!;
  assert.match(page, /REJECT[\s\S]*abc123[\s\S]*未覆盖暂停流程/);
  assert.match(page, /npm test[\s\S]*bca987[\s\S]*退出码 3/);
  assert.doesNotMatch(page, /自动验收报告/);
});

test('切换任务及同任务换版时审批意见独立，分别按所见版本批准和打回', async (t) => {
  const api = await workbench(t);
  await enterOpinion('A 的意见');
  await click('任务B');
  assert.equal(opinion().value, '');
  await enterOpinion('B 旧版的意见');
  api.tasks[1].proposalVersion++;
  await taskUpdated('B');
  assert.equal(opinion().value, '');

  await enterOpinion('B 新版需要补充');
  await click('打回修改');
  await click('任务A');
  assert.equal(opinion().value, '');
  await enterOpinion('A 通过');
  await click('批准方案');
  assert.deepEqual(api.writes, [
    { method: 'POST', path: '/api/tasks/B/reject', body: { proposalVersion: 9, comment: 'B 新版需要补充' } },
    { method: 'POST', path: '/api/tasks/A/approve', body: { proposalVersion: 2, comment: 'A 通过' } },
  ]);
  assert.equal(button('实时日志').getAttribute('aria-pressed'), 'true');
});

for (const status of [200, 409]) {
  test(`批准仅提交一次，A 的迟到响应（${status}）不影响 B 的输入、页签及详情`, async (t) => {
    const api = await workbench(t);
    const finish = api.delay('/api/tasks/A/approve');
    await enterOpinion('A 批准');
    const approve = button('批准方案');
    const reject = button('打回修改');
    await act(() => {
      approve.click();
      approve.click();
      reject.click();
    });
    assert.deepEqual(api.writes, [
      { method: 'POST', path: '/api/tasks/A/approve', body: { proposalVersion: 2, comment: 'A 批准' } },
    ]);
    await click('任务B');
    await enterOpinion('B 自己的意见');
    await click('Diff 与验收');
    const readsBefore = api.reads.length;
    await act(() => finish({ ok: status === 200 }, status));
    assert.equal(opinion().value, 'B 自己的意见');
    assert.equal(button('Diff 与验收').getAttribute('aria-pressed'), 'true');
    assert.equal(document.querySelector('#work-title')?.textContent, 'B · 任务B');
    assert.ok(!api.reads.slice(readsBefore).includes('/api/tasks/A'), '已离开的任务不应重新请求详情');
    assert.doesNotMatch(document.body.textContent!, /重新确认/);
  });
}

test('详情刷新途中切换任务，迟到的 A 详情不能替换 B 面板', async (t) => {
  const api = await workbench(t);
  const finish = api.delay('/api/tasks/A');
  await taskUpdated('A');
  await click('任务B');
  await enterOpinion('保留 B 的输入');
  await act(() => finish(detail(api.tasks[0])));
  assert.equal(document.querySelector('#work-title')?.textContent, 'B · 任务B');
  assert.equal(opinion().value, '保留 B 的输入');
});

test('同一任务已切到新版时，旧版迟到的 409 刷新详情并保留新版意见和页签', async (t) => {
  const api = await workbench(t);
  const finish = api.delay('/api/tasks/A/approve');
  await enterOpinion('旧版意见');
  await click('批准方案');
  api.tasks[0].proposalVersion++;
  await taskUpdated('A');
  assert.equal(opinion().value, '');
  await enterOpinion('新版意见');
  await click('Diff 与验收');
  const readCount = api.reads.filter((path) => path === '/api/tasks/A').length;

  await act(() => finish({ error: 'Conflict' }, 409));
  assert.ok(api.reads.filter((path) => path === '/api/tasks/A').length > readCount);
  assert.match(document.body.textContent!, /重新确认/);
  assert.equal(opinion().value, '新版意见');
  assert.equal(button('Diff 与验收').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(api.writes, [
    { method: 'POST', path: '/api/tasks/A/approve', body: { proposalVersion: 2, comment: '旧版意见' } },
  ]);
});

test('409 显示中文提示并重读当前详情，新版需要用户再次确认', async (t) => {
  const api = await workbench(t);
  await enterOpinion('针对旧稿');
  const finishDetail = api.delay('/api/tasks/A');
  api.tasks[0] = { ...api.tasks[0], proposalVersion: 3, title: '列表中的新版任务A' };
  await taskUpdated('A');
  assert.equal(button('列表中的新版任务A').getAttribute('aria-current'), 'true');
  assert.match(document.body.textContent!, /技术方案 \(v2\)/);

  const finish = api.delay('/api/tasks/A/reject');
  await click('打回修改');
  assert.deepEqual(api.writes, [
    { method: 'POST', path: '/api/tasks/A/reject', body: { proposalVersion: 2, comment: '针对旧稿' } },
  ]);
  const readCount = api.reads.filter((path) => path === '/api/tasks/A').length;
  await act(() => finish({ error: 'Conflict' }, 409));
  // 先返回在途的旧稿，只有冲突后的补读能取得新版。
  const finishReload = api.delay('/api/tasks/A');
  await act(async () => finishDetail(detail(makeTask('A', 2))));
  assert.equal(api.reads.filter((path) => path === '/api/tasks/A').length, readCount + 1);
  await act(async () => finishReload(detail(api.tasks[0])));
  assert.match(document.body.textContent!, /技术方案 \(v3\)/);
  assert.match(document.body.textContent!, /重新确认/);
  assert.equal(opinion().value, '');
  assert.equal(api.writes.length, 1);
  await enterOpinion('新版已补充');
  await click('批准方案');
  assert.deepEqual(api.writes[1], {
    method: 'POST', path: '/api/tasks/A/approve', body: { proposalVersion: 3, comment: '新版已补充' },
  });
});

test('DAG 待审改派使用当前所见版本，冲突后刷新', async (t) => {
  const api = await workbench(t);
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="子任务 A-S1 的执行实例"]');
  assert.ok(select);
  const finish = api.delay('/api/subtasks/A-S1');
  await choose(select, 'backup');
  assert.deepEqual(api.writes, [
    { method: 'PATCH', path: '/api/subtasks/A-S1', body: { workerId: 'backup', proposalVersion: 2 } },
  ]);
  api.tasks[0].proposalVersion++;
  await act(() => finish({ error: 'Conflict' }, 409));
  assert.match(document.body.textContent!, /技术方案 \(v3\)/);
  assert.match(document.body.textContent!, /重新确认/);
  assert.equal(api.writes.length, 1);
});

test('监工仅确认有原始现场凭据的方案，历史围栏和纯正文动作只允许阅读', async (t) => {
  const api = new TestApi();
  const subtasks = [
    { title: '第一步', prompt: '修改页面', wave: 1, workerId: 'coder', ownedPaths: ['src/a', 'web/a'], maxRetries: 0 },
    { title: '第二步', prompt: '验收页面', wave: 2, workerId: 'backup', ownedPaths: ['test/a'], maxRetries: 3 },
  ];
  const binding = { actionId: 'card-abc', proposalVersion: 2, executionRunId: null, executionId: null,
    revision: api.tasks[0].updatedAt };
  const action = { type: 'update_proposal', proposalMarkdown: '新方案全文', subtasks, binding };
  const fenced = { ...action, proposalMarkdown: '围栏方案', subtasks: subtasks.slice(1) };
  const legacy = { type: 'update_proposal', proposalMarkdown: '旧版方案正文' };
  const base = {
    taskId: 'A', role: 'assistant', mode: 'diagnose', workerId: 'coder', subtaskId: null,
    createdAt: '2026-01-01T00:00:00Z',
  } as const;
  api.history = [
    { ...base, id: 1, content: '结构化建议', action },
    { ...base, id: 2, content: ['围栏建议', '```hub-action', JSON.stringify(fenced), '```'].join('\n'),
      action: { type: fenced.type, proposalMarkdown: fenced.proposalMarkdown } },
    { ...base, id: 3, content: '历史建议', action: legacy },
    { ...base, id: 4, content: '旧分工', action: { ...action, binding: { ...binding, proposalVersion: 1 } } },
  ];
  await workbench(t, api);
  await click('监工对话');
  const [structuredCard, fencedCard, legacyCard, staleCard] = document.querySelectorAll('article.chat-message');
  assert.match(staleCard.textContent!, /已变更/);
  assert.ok(button('确认下发执行', staleCard).disabled);
  assert.match(legacyCard.textContent!, /旧版方案正文/);
  assert.match(legacyCard.textContent!, /补.{0,12}清单/);
  assert.ok(![...legacyCard.querySelectorAll('button')].some((item) => !item.disabled));
  await click('确认下发执行', structuredCard);
  assert.match(fencedCard.textContent!, /缺少现场凭据/);
  assert.ok(![...fencedCard.querySelectorAll('button')].some((item) => !item.disabled));
  assert.deepEqual(api.writes, [
    { method: 'POST', path: '/api/tasks/A/actions', body: action },
  ]);
});

test('手工转派提交当前轮次和子任务凭据，排队后的中断回执可见', async (t) => {
  const api = new TestApi();
  const task = { ...api.tasks[0], executionRunId: 'run-9', status: 'PAUSED_ATTENTION' };
  const page = detail(task);
  const site = { ...page.subtasks[0], executionId: 'site-4', updatedAt: '2026-01-01T01:00:00Z', status: 'FAILED' };
  const current = { ...page, subtasks: [site] };
  api.delay('/api/tasks/A')(current);
  await workbench(t, api);
  const form = document.querySelector<HTMLFormElement>('form[aria-label="转派子任务 A-S1"]');
  assert.ok(form);
  const select = form.querySelector('select')!;
  await choose(select, 'backup');
  const accept = api.delay('/api/tasks/A/actions');
  await click('转派', form);
  const body = api.writes[0].body as { binding: { actionId: string } };
  const actionId = body.binding.actionId;
  assert.match(actionId, /^manual-/);
  assert.deepEqual(body, {
    type: 'reassign_subtask', subtaskId: site.id, targetWorkerId: 'backup',
    binding: { actionId, proposalVersion: 2, executionRunId: 'run-9', executionId: 'site-4', revision: site.updatedAt },
  });
  const receipt = { actionId, subtaskId: site.id, status: 'queued', detail: '排队等待空闲工人' };
  api.delay('/api/tasks/A')({ ...current, actionReceipts: [receipt] });
  await act(() => accept({ ok: true, receipt }));
  assert.match(document.body.textContent!, /监工指令已排队/);
  api.delay('/api/tasks/A')({ ...current, actionReceipts: [{ ...receipt, status: 'interrupted', detail: '服务已重启' }] });
  await taskUpdated('A');
  assert.match(document.body.textContent!, /指令中断，需重新下发/);
  assert.doesNotMatch(document.body.textContent!, /排队等待空闲工人/);
  assert.doesNotMatch(document.body.textContent!, /恢复原指令/);
  const recovery = { token: '原排队凭据', workerId: 'backup', kind: 'reassign_subtask', instruction: '继续原交接' };
  api.delay('/api/tasks/A')({ ...current, actionReceipts: [{ ...receipt, status: 'interrupted', detail: '等待时重启', recovery }] });
  await taskUpdated('A');
  assert.match(document.body.textContent!, /转派给 backup · 继续原交接/);
  await click('恢复原指令');
  assert.deepEqual(api.writes[1], { method: 'POST', path: `/api/tasks/A/actions/${actionId}/resume`, body: { token: recovery.token } });
});

test('连续双击打回修改只发出一次带 Idempotency-Key 的请求', async (t) => {
  const api = await workbench(t);
  await enterOpinion('前后端拆分一下子任务');
  const finish = api.delay('/api/tasks/A/reject');
  const rejectBtn = button('打回修改');
  await act(() => {
    rejectBtn.click();
    rejectBtn.click();
  });
  assert.equal(api.writes.length, 1);
  assert.deepEqual(api.writes[0], {
    method: 'POST',
    path: '/api/tasks/A/reject',
    body: { proposalVersion: 2, comment: '前后端拆分一下子任务' },
  });
  assert.ok(api.writeHeaders[0].get('Idempotency-Key'), '打回请求应携带 Idempotency-Key');
  assert.equal(rejectBtn.disabled, true);
  api.tasks[0].status = 'PLANNING';
  await act(() => finish(api.tasks[0]));
});
