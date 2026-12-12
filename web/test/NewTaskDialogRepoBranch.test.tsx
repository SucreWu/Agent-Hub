import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act, type ComponentProps } from 'react';
import { NewTaskDialog } from '../src/NewTaskDialog';
import type { RepoBranchesResponse, RepoRecord, TaskRecord } from '../src/api';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser,
  document: browser.document,
  HTMLElement: browser.HTMLElement,
  Event: browser.Event,
  File: browser.File,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
after(() => browser.happyDOM.close());

const repos: readonly RepoRecord[] = [
  { id: 'frontend', name: '前端仓库', path: 'D:/repos/frontend', defaultBranch: 'main', verifyCommand: '' },
  { id: 'backend', name: '后端仓库', path: 'D:/repos/backend', defaultBranch: 'develop', verifyCommand: '' },
];
const branchLists: Record<string, RepoBranchesResponse> = {
  frontend: {
    repoId: 'frontend',
    defaultBranch: 'main',
    isGitRepo: true,
    currentBranch: 'main',
    branches: ['main', 'feat/existing'],
  },
  backend: {
    repoId: 'backend',
    defaultBranch: 'release',
    isGitRepo: true,
    currentBranch: 'release',
    branches: ['release', 'fix/backend'],
  },
};

interface TaskRequest {
  repoId: string;
  title: string;
  requirement: string;
  architectDriver: string;
  siyuanNotebookId: string | null;
  targetBranch?: string;
  createBranchIfMissing?: boolean;
}

async function mount(
  t: TestContext,
  props: Partial<ComponentProps<typeof NewTaskDialog>> = {},
  readBranches: (repoId: string) => Response | Promise<Response> = (repoId) => Response.json(branchLists[repoId]),
  handleExtraRequest?: (path: string, init?: RequestInit) => Response | undefined,
) {
  const reads: { path: string; signal?: AbortSignal | null }[] = [];
  const submissions: { body: TaskRequest; idempotencyKey: string | null }[] = [];
  const onCreated = t.mock.fn<(task: TaskRecord) => void>();
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    const branchPath = /^\/api\/repos\/([^/]+)\/branches$/.exec(path);
    if (branchPath && (init?.method ?? 'GET') === 'GET') {
      reads.push({ path, signal: init?.signal });
      return readBranches(decodeURIComponent(branchPath[1]));
    }
    if (path === '/api/tasks' && init?.method === 'POST') {
      const body: TaskRequest = JSON.parse(String(init.body));
      submissions.push({ body, idempotencyKey: new Headers(init.headers).get('Idempotency-Key') });
      return Response.json({ ...body, id: 'T-001', targetBranch: body.targetBranch ?? branchLists[body.repoId]?.defaultBranch });
    }
    const extraResponse = handleExtraRequest?.(path, init);
    if (extraResponse) return extraResponse;
    assert.fail(`收到意外请求：${init?.method ?? 'GET'} ${path}`);
  });

  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  const render = async (open: boolean) => {
    await act(() => root.render(
      <NewTaskDialog repoId="frontend" onClose={() => {}} onCreated={onCreated} {...props} open={open} />,
    ));
  };
  await render(true);
  return { container, reads, submissions, onCreated, render };
}

function field<T extends Element>(container: ParentNode, label: string): T {
  const element = container.querySelector<T>(`[aria-label="${label}"]`);
  assert.ok(element, `找不到字段：${label}`);
  return element;
}

async function choose(select: HTMLSelectElement, value: string) {
  assert.ok([...select.options].some((option) => option.value === value), `找不到选项：${value}`);
  await act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function typeText(input: HTMLInputElement, value: string) {
  await act(() => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit(container: ParentNode) {
  await typeText(field(container, '需求标题'), '验证需求目标分支');
  const button = container.querySelector<HTMLButtonElement>('button[type="submit"]');
  assert.ok(button);
  assert.equal(button.disabled, false);
  await act(() => button.click());
}

test('打开时优先选择传入的仓库，切仓清空分支并重新拉取，重新打开时恢复首选仓库', async (t) => {
  const { container, reads, render } = await mount(t, { repoId: 'backend', repos });
  const repo = field<HTMLSelectElement>(container, '目标仓库');
  const branch = field<HTMLSelectElement>(container, '仓库分支');
  const custom = field<HTMLInputElement>(container, '自定义本地分支');
  assert.equal(repo.value, 'backend');
  assert.deepEqual([...repo.options].map((option) => option.textContent), [
    '前端仓库（默认：main）',
    '后端仓库（默认：develop）',
  ]);
  assert.equal(branch.options[0].textContent, '默认分支（release）');
  await choose(branch, 'fix/backend');
  await typeText(custom, 'feat/backend-draft');
  await choose(repo, 'frontend');

  assert.deepEqual(reads.map(({ path }) => path), ['/api/repos/backend/branches', '/api/repos/frontend/branches']);
  assert.equal(reads[0].signal?.aborted, true);
  assert.deepEqual([...branch.options].map((option) => option.value), ['', 'main', 'feat/existing']);
  assert.equal(branch.value, '');
  assert.equal(custom.value, '');

  await render(false);
  await render(true);
  assert.equal(repo.value, 'backend');
  assert.equal(reads.at(-1)?.path, '/api/repos/backend/branches');
});

test('忽略切仓后才返回的旧分支列表', async (t) => {
  const oldResponse = Promise.withResolvers<Response>();
  const { container, reads } = await mount(t, { repos }, (repoId) =>
    repoId === 'frontend' ? oldResponse.promise : Response.json(branchLists[repoId]));
  assert.match(container.textContent!, /正在加载本地分支/);
  await choose(field(container, '目标仓库'), 'backend');
  await act(() => oldResponse.resolve(Response.json(branchLists.frontend)));

  assert.equal(reads[0].signal?.aborted, true);
  assert.deepEqual([...field<HTMLSelectElement>(container, '仓库分支').options].map((option) => option.value), [
    '', 'release', 'fix/backend',
  ]);
});

test('无匹配的首选仓库时选中列表首项，切仓后可直接提交并使用默认分支', async (t) => {
  const { container, submissions, onCreated } = await mount(t, { repoId: 'missing', repos });
  const repo = field<HTMLSelectElement>(container, '目标仓库');
  assert.equal(repo.value, 'frontend');
  await choose(repo, 'backend');
  await submit(container);

  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].body, {
    repoId: 'backend',
    title: '验证需求目标分支',
    requirement: '',
    architectDriver: 'antigravity',
    siyuanNotebookId: null,
  });
  assert.ok(submissions[0].idempotencyKey);
  assert.equal(onCreated.mock.calls[0]?.arguments[0].targetBranch, 'release');
  assert.equal(repo.value, 'frontend');
});

test('选择已有本地分支后将该分支提交为目标分支', async (t) => {
  const { container, submissions } = await mount(t, { repos });
  const branch = field<HTMLSelectElement>(container, '仓库分支');
  await choose(branch, 'feat/existing');
  await submit(container);

  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].body.targetBranch, 'feat/existing');
  assert.equal(submissions[0].body.createBranchIfMissing, true);
  assert.equal(branch.value, '');
});

test('不存在的自定义分支提示自动新建，提交时优先于下拉分支', async (t) => {
  const { container, submissions } = await mount(t, { repoId: 'backend', repos });
  await choose(field(container, '仓库分支'), 'fix/backend');
  const custom = field<HTMLInputElement>(container, '自定义本地分支');
  await typeText(custom, '  feat/new-local-branch  ');
  assert.match(container.textContent!, /本地不存在分支 `feat\/new-local-branch`，创建需求时将基于 `release` 自动新建本地分支/);
  await submit(container);

  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].body.targetBranch, 'feat/new-local-branch');
  assert.equal(submissions[0].body.createBranchIfMissing, true);
  assert.equal(custom.value, '');
});

test('已有的自定义分支提示直接使用', async (t) => {
  const { container, submissions } = await mount(t, { repos });
  await typeText(field(container, '自定义本地分支'), 'feat/existing');
  assert.match(container.textContent!, /本地已存在分支 `feat\/existing`，将直接使用/);
  await submit(container);

  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].body.targetBranch, 'feat/existing');
});

test('非法自定义分支即时提示错误并阻止建单，修正后可提交', async (t) => {
  const { container, submissions } = await mount(t, { repos });
  const custom = field<HTMLInputElement>(container, '自定义本地分支');
  await choose(field(container, '仓库分支'), 'feat/existing');
  for (const name of ['feat/with space', 'feat/a..b', '-feature', '/feature', 'feat/agent-run/1', 'agent-candidate/1']) {
    await typeText(custom, name);
    assert.equal(custom.getAttribute('aria-invalid'), 'true', name);
    assert.match(container.textContent!, /分支名格式不合法/, name);
    await submit(container);
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /分支名格式不合法/, name);
    assert.equal(submissions.length, 0, name);
  }
  await typeText(custom, '');
  assert.equal(custom.getAttribute('aria-invalid'), 'false');
  assert.equal(container.querySelector('[role="alert"]'), null);
  await submit(container);
  assert.equal(submissions[0]?.body.targetBranch, 'feat/existing');
});

test('旧调用方只传 repoId 时，分支拉取失败仍可按默认分支建单', async (t) => {
  const { container, reads, submissions } = await mount(t, {}, () =>
    Response.json({ error: '仓库暂不可读' }, { status: 500 }));
  assert.equal(container.querySelector('[aria-label="目标仓库"]'), null);
  assert.equal(reads[0]?.path, '/api/repos/frontend/branches');
  assert.equal(field<HTMLSelectElement>(container, '仓库分支').options[0].textContent, '默认分支（main）');
  assert.match(container.textContent!, /仓库暂不可读/);
  await submit(container);

  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].body.repoId, 'frontend');
  assert.equal(Object.hasOwn(submissions[0].body, 'targetBranch'), false);
});

test('粘贴的附件上传失败后锁定仓库和分支，重试原任务并回收临时附件', async (t) => {
  const extraRequests: string[] = [];
  let attachmentUploads = 0;
  const siyuanGroups = [{ id: 'group-a', name: '测试分组' }];
  const { container, submissions, onCreated } = await mount(t, { repos, siyuanGroups }, undefined, (path, init) => {
    extraRequests.push(`${init?.method} ${path}`);
    if (path === '/api/attachments/temp') return Response.json({ tempId: 'temp-a' });
    if (path === '/api/tasks/T-001/attachments') {
      assert.deepEqual(JSON.parse(String(init?.body)), { tempId: 'temp-a' });
      attachmentUploads += 1;
      if (attachmentUploads === 1) return Response.json({ error: '附件上传失败' }, { status: 500 });
    }
    return Response.json({ ok: true });
  });
  await choose(field(container, '目标仓库'), 'backend');
  await choose(field(container, '仓库分支'), 'fix/backend');
  const group = [...container.querySelectorAll('select')].find((select) => select.options[0].textContent === '未分组');
  assert.ok(group);
  await choose(group, 'group-a');

  const dialog = container.querySelector('dialog');
  assert.ok(dialog);
  const clipboardData = new browser.DataTransfer();
  clipboardData.items.add(new browser.File(['截图'], '截图.png', { type: 'image/png' }));
  await act(() => dialog.dispatchEvent(new browser.ClipboardEvent('paste', { bubbles: true, clipboardData })));
  await act(() => field<HTMLButtonElement>(container, '查看 截图.png').click());
  await submit(container);

  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].body.repoId, 'backend');
  assert.equal(submissions[0].body.targetBranch, 'fix/backend');
  assert.equal(submissions[0].body.siyuanNotebookId, 'group-a');
  assert.equal(submissions[0].body.architectDriver, 'manual');
  assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /附件上传失败/);
  assert.equal(onCreated.mock.callCount(), 0);
  assert.equal(field<HTMLSelectElement>(container, '目标仓库').disabled, true);
  assert.equal(field<HTMLSelectElement>(container, '仓库分支').disabled, true);
  assert.equal(field<HTMLInputElement>(container, '自定义本地分支').disabled, true);

  const retry = container.querySelector<HTMLButtonElement>('button[type="submit"]');
  assert.ok(retry);
  assert.equal(retry.textContent, '继续提交');
  await act(() => retry.click());

  assert.equal(submissions.length, 1);
  assert.equal(onCreated.mock.callCount(), 1);
  assert.deepEqual(extraRequests, [
    'POST /api/attachments/temp',
    'POST /api/attachments/temp/temp-a/open',
    'POST /api/tasks/T-001/attachments',
    'POST /api/tasks/T-001/attachments',
    'POST /api/tasks/T-001/plan',
    'DELETE /api/attachments/temp/temp-a',
  ]);
});
