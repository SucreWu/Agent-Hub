import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import type { RepoInspectResponse, RepoRecord } from '../src/api';
import { SettingsDrawer } from '../src/SettingsDrawer';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, HTMLElement: browser.HTMLElement, Event: browser.Event,
  FormData: browser.FormData, ResizeObserver: browser.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
after(() => browser.happyDOM.close());

const legacyRepo: RepoRecord = {
  id: 'repo-1', name: 'legacy', path: 'D:\\repos\\legacy', defaultBranch: 'main', verifyCommand: 'npm test',
};
const inspectSingle: RepoInspectResponse = {
  path: 'D:\\repos\\solo', mode: 'single', isGitRepo: true,
  repos: [{
    name: 'solo', path: 'D:\\repos\\solo', currentBranch: 'main',
    branches: ['main', 'dev'], suggestedDefaultBranch: 'main', alreadyAdded: false,
  }],
};
const inspectMulti: RepoInspectResponse = {
  path: 'D:\\repos', mode: 'multi', isGitRepo: false,
  repos: [
    { name: 'alpha', path: 'D:\\repos\\alpha', currentBranch: 'main', branches: ['main', 'feature-a'], suggestedDefaultBranch: 'main', alreadyAdded: false },
    { name: 'beta', path: 'D:\\repos\\beta', currentBranch: 'dev', branches: ['dev'], suggestedDefaultBranch: 'dev', alreadyAdded: false },
    { name: 'gamma', path: 'D:\\repos\\gamma', currentBranch: 'main', branches: ['main'], suggestedDefaultBranch: 'main', alreadyAdded: true },
  ],
};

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
function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const found = [...root.querySelectorAll('button')].find((button) => button.textContent!.includes(text));
  assert.ok(found, `未找到按钮：${text}`);
  return found as HTMLButtonElement;
}
function drawer(props: Partial<Parameters<typeof SettingsDrawer>[0]> = {}) {
  return (
    <SettingsDrawer repos={[]} workers={[]} onRepoSaved={() => {}} onWorkerSaved={() => {}} onClose={() => {}} {...props} />
  );
}

test('检测单仓 Git 目录展示分支列表：选择特定分支提交所选分支，不选分支默认 main', async (t) => {
  const posts: { name: string; path: string; defaultBranch?: string; verifyCommand?: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    if (target === '/api/repos/inspect') return Response.json(inspectSingle);
    if (target === '/api/repos' && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      posts.push(payload);
      return Response.json({ id: `repo-${posts.length}`, ...payload });
    }
    return Response.json({});
  });
  const saved: RepoRecord[] = [];
  const container = await render(t, drawer({ onRepoSaved: (repo) => saved.push(repo) }));
  const panel = container.querySelector('#settings-panel-repos')!;

  await typeText(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!, 'D:\\repos\\solo');
  await act(() => buttonByText(panel, '检测目录').click());

  const branchSelect = panel.querySelector<HTMLSelectElement>('select[name="repoBranch"]')!;
  assert.ok(branchSelect, '单仓探测后应展示分支下拉框');
  assert.match(branchSelect.textContent!, /默认（main）/);
  assert.match(branchSelect.textContent!, /main（当前）/);
  assert.ok(branchSelect.querySelector('option[value="dev"]'));
  assert.equal(panel.querySelector<HTMLInputElement>('input[name="repoName"]')!.value, 'solo', '应自动填入探测到的仓库名');

  await choose(branchSelect, 'dev');
  await act(() => buttonByText(panel, '添加仓库').click());
  assert.equal(posts.length, 1);
  assert.equal(posts[0].defaultBranch, 'dev');
  assert.equal(posts[0].path, 'D:\\repos\\solo');
  assert.equal(saved.length, 1);
  assert.match(container.textContent!, /已添加仓库「solo」/);

  // 再次探测后不选分支，提交应默认使用 main。
  await typeText(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!, 'D:\\repos\\solo');
  await act(() => buttonByText(panel, '检测目录').click());
  const againSelect = panel.querySelector<HTMLSelectElement>('select[name="repoBranch"]')!;
  assert.equal(againSelect.value, '');
  await act(() => buttonByText(panel, '添加仓库').click());
  assert.equal(posts.length, 2);
  assert.equal(posts[1].defaultBranch, 'main');
});

test('未检测直接填写名称与绝对路径也可添加，默认分支留空使用 main', async (t) => {
  const posts: { defaultBranch?: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    if (String(url) === '/api/repos' && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      posts.push(payload);
      return Response.json({ id: `repo-${posts.length}`, ...payload });
    }
    return Response.json({});
  });
  const container = await render(t, drawer());
  const panel = container.querySelector('#settings-panel-repos')!;
  await typeText(panel.querySelector<HTMLInputElement>('input[name="repoName"]')!, 'manual');
  await typeText(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!, 'D:\\repos\\manual');
  await act(() => buttonByText(panel, '添加仓库').click());
  assert.equal(posts.length, 1);
  assert.equal(posts[0].defaultBranch, 'main');
});

test('探测包含多个 Git 子项目的父目录：展示独立分支下拉并批量添加所选仓库', async (t) => {
  const posts: { name: string; path: string; defaultBranch?: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    if (target === '/api/repos/inspect') return Response.json(inspectMulti);
    if (target === '/api/repos' && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      posts.push(payload);
      return Response.json({ id: `repo-${posts.length}`, ...payload });
    }
    return Response.json({});
  });
  const saved: RepoRecord[] = [];
  const container = await render(t, drawer({ onRepoSaved: (repo) => saved.push(repo) }));
  const panel = container.querySelector('#settings-panel-repos')!;

  await typeText(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!, 'D:\\repos');
  await act(() => buttonByText(panel, '检测目录').click());

  const rows = [...panel.querySelectorAll<HTMLLIElement>('li[data-path]')];
  assert.equal(rows.length, 3, '应展示 3 个检测到的 Git 项目');
  const [alphaRow, betaRow, gammaRow] = rows;
  const alphaBox = alphaRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const betaBox = betaRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const gammaBox = gammaRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  assert.equal(alphaBox.checked, true, '未添加的项目默认勾选');
  assert.equal(betaBox.checked, true);
  assert.equal(gammaBox.disabled, true, '已添加项目禁用勾选');
  assert.match(gammaRow.textContent!, /已添加/);

  // 每个子项目有独立的仓库名输入框与分支下拉框。
  const alphaName = alphaRow.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
  const alphaSelect = alphaRow.querySelector('select')!;
  const betaSelect = betaRow.querySelector('select')!;
  assert.equal(alphaName.value, 'alpha');
  assert.ok(alphaSelect.querySelector('option[value="feature-a"]'));
  assert.ok(betaSelect.querySelector('option[value="dev"]'));

  // alpha 选择特定分支，beta 保持默认；取消勾选 beta 后先只添加 alpha。
  await choose(alphaSelect, 'feature-a');
  await act(() => { betaRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
  await act(() => buttonByText(panel, '批量添加所选仓库').click());
  assert.deepEqual(posts.map((item) => item.name), ['alpha']);
  assert.equal(posts[0].defaultBranch, 'feature-a');
  assert.equal(posts[0].path, 'D:\\repos\\alpha');
  assert.equal(saved.length, 1);

  // 再勾选 beta 批量添加，汇总反馈成功数量。
  const rowByPath = (path: string) =>
    [...panel.querySelectorAll<HTMLLIElement>('li[data-path]')].find((row) => row.dataset.path === path)!;
  const betaBoxAfter = rowByPath('D:\\repos\\beta')
    .querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(() => { betaBoxAfter.click(); });
  assert.equal(betaBoxAfter.checked, true);
  await act(() => buttonByText(panel, '批量添加所选仓库').click());
  assert.equal(posts.length, 2);
  assert.equal(posts[1].name, 'beta');
  assert.equal(posts[1].defaultBranch, 'main', '未选分支默认 main');
  assert.equal(saved.length, 2);
});

test('选择目录成功返回单仓后自动填入路径并触发探测，填充仓库名与分支下拉', async (t) => {
  const pickBodies: string[] = [];
  const inspectPaths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    if (target === '/api/repos/pick-directory') {
      pickBodies.push(String(init?.body));
      return Response.json({ cancelled: false, path: 'D:\\repos\\solo' });
    }
    if (target === '/api/repos/inspect') {
      inspectPaths.push(JSON.parse(String(init?.body)).path);
      return Response.json(inspectSingle);
    }
    return Response.json({});
  });
  const container = await render(t, drawer());
  const panel = container.querySelector('#settings-panel-repos')!;

  await act(() => buttonByText(panel, '选择目录…').click());

  assert.deepEqual(pickBodies, ['{}']);
  assert.deepEqual(inspectPaths, ['D:\\repos\\solo']);
  assert.equal(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!.value, 'D:\\repos\\solo');
  assert.equal(panel.querySelector<HTMLInputElement>('input[name="repoName"]')!.value, 'solo');
  const branchSelect = panel.querySelector<HTMLSelectElement>('select[name="repoBranch"]')!;
  assert.ok(branchSelect, '单仓探测后应自动展示分支下拉框');
  assert.match(branchSelect.textContent!, /main（当前）/);
  assert.ok(branchSelect.querySelector('option[value="dev"]'));
});

test('选择目录返回多仓父目录时传入规范化 initialPath，等待期间禁用表单并自动展示批量勾选列表', async (t) => {
  const pickBodies: string[] = [];
  let resolvePick!: (value: Response) => void;
  const pickPromise = new Promise<Response>((resolve) => { resolvePick = resolve; });
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    if (target === '/api/repos/pick-directory') {
      pickBodies.push(String(init?.body));
      return pickPromise;
    }
    if (target === '/api/repos/inspect') return Response.json(inspectMulti);
    return Response.json({});
  });
  const container = await render(t, drawer());
  const panel = container.querySelector('#settings-panel-repos')!;

  await typeText(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!, '  "D:\\repos"  ');
  const pickButton = buttonByText(panel, '选择目录…');
  await act(() => pickButton.click());

  assert.deepEqual(pickBodies, ['{"initialPath":"D:\\\\repos"}']);
  assert.equal(pickButton.textContent, '等待选择目录…');
  assert.equal(pickButton.disabled, true);
  assert.equal(buttonByText(panel, '检测目录').disabled, true);
  assert.equal(panel.querySelector<HTMLFieldSetElement>('fieldset')!.disabled, true);
  assert.equal(panel.querySelectorAll('li[data-path]').length, 0);

  await act(() => { resolvePick(Response.json({ cancelled: false, path: 'D:\\repos' })); });

  assert.equal(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!.value, 'D:\\repos');
  const rows = [...panel.querySelectorAll<HTMLLIElement>('li[data-path]')];
  assert.equal(rows.length, 3, '应自动展示 3 个检测到的 Git 子项目');
  assert.equal(rows[0].querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, true);
  assert.equal(rows[2].querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled, true);
  assert.ok(buttonByText(panel, '批量添加所选仓库'));
});

test('系统目录选择器取消时不覆盖原输入、不触发探测也不展示报错', async (t) => {
  let pickCount = 0;
  let inspectCount = 0;
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    if (String(url) === '/api/repos/pick-directory') {
      pickCount += 1;
      return Response.json({ cancelled: true, path: null });
    }
    if (String(url) === '/api/repos/inspect') inspectCount += 1;
    return Response.json({});
  });
  const container = await render(t, drawer());
  const panel = container.querySelector('#settings-panel-repos')!;

  await typeText(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!, 'D:\\repos\\keep');
  await act(() => buttonByText(panel, '选择目录…').click());

  assert.equal(pickCount, 1);
  assert.equal(inspectCount, 0, '取消选择不应触发目录探测');
  assert.equal(panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!.value, 'D:\\repos\\keep');
  assert.equal(panel.querySelector('[role="alert"]'), null);
  assert.equal(buttonByText(panel, '选择目录…').disabled, false);
});

test('切换设置标签时取消待选目录请求，返回后可再次打开', async (t) => {
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    if (String(url) !== '/api/repos/pick-directory') return Response.json({});
    assert.ok(init?.signal);
    signals.push(init.signal);
    if (signals.length > 1) return Response.json({ cancelled: true, path: null });
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  });
  const container = await render(t, drawer());
  await act(() => buttonByText(container, '选择目录…').click());
  await act(() => buttonByText(container, '工人实例池').click());
  assert.equal(signals[0]?.aborted, true);
  await act(() => buttonByText(container, '受管仓库').click());
  await act(() => buttonByText(container, '选择目录…').click());
  assert.equal(signals.length, 2);
});

test('选择目录返回 501 时展示降级提示，仍可粘贴带引号路径并点击检测目录正常添加', async (t) => {
  const inspectPaths: string[] = [];
  const posts: { name: string; path: string; defaultBranch?: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    if (target === '/api/repos/pick-directory') {
      return Response.json({ error: '未找到可用的系统目录选择工具（zenity / kdialog）' }, { status: 501 });
    }
    if (target === '/api/repos/inspect') {
      inspectPaths.push(JSON.parse(String(init?.body)).path);
      return Response.json(inspectSingle);
    }
    if (target === '/api/repos' && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      posts.push(payload);
      return Response.json({ id: `repo-${posts.length}`, ...payload });
    }
    return Response.json({});
  });
  const container = await render(t, drawer());
  const panel = container.querySelector('#settings-panel-repos')!;

  await act(() => buttonByText(panel, '选择目录…').click());
  const alert = panel.querySelector('[role="alert"]')!;
  assert.match(alert.textContent!, /未找到可用的系统目录选择工具/);
  assert.match(alert.textContent!, /粘贴本地目录路径/);
  assert.equal(inspectPaths.length, 0);

  const pathInput = panel.querySelector<HTMLInputElement>('input[name="repoPath"]')!;
  await act(() => {
    const pasteEvent = new browser.Event('paste', { bubbles: true, cancelable: true });
    Object.assign(pasteEvent, { clipboardData: { getData: () => '  "D:\\repos\\solo"  ' } });
    pathInput.dispatchEvent(pasteEvent);
  });
  assert.equal(pathInput.value, 'D:\\repos\\solo', 'onPaste 应清理首尾空白与外层双引号');

  await typeText(pathInput, '"D:\\repos\\solo"');
  await act(() => buttonByText(panel, '检测目录').click());
  assert.deepEqual(inspectPaths, ['D:\\repos\\solo']);
  assert.equal(pathInput.value, 'D:\\repos\\solo');
  assert.equal(panel.querySelector('[role="alert"]'), null, '重新检测成功后应清除选择器报错');

  await act(() => buttonByText(panel, '添加仓库').click());
  assert.equal(posts.length, 1);
  assert.equal(posts[0].name, 'solo');
  assert.equal(posts[0].path, 'D:\\repos\\solo');
});

test('已注册仓库可展开编辑：加载分支列表并通过 PATCH 切换默认分支', async (t) => {
  const patches: { name?: string; defaultBranch?: string; verifyCommand?: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    if (target === '/api/repos/repo-1/branches') {
      return Response.json({
        repoId: 'repo-1', defaultBranch: 'main', isGitRepo: true, currentBranch: 'dev', branches: ['main', 'dev'],
      });
    }
    if (target === '/api/repos/repo-1' && init?.method === 'PATCH') {
      const payload = JSON.parse(String(init.body));
      patches.push(payload);
      return Response.json({ ...legacyRepo, ...payload });
    }
    return Response.json({});
  });
  const saved: RepoRecord[] = [];
  const container = await render(t, drawer({ repos: [legacyRepo], onRepoSaved: (repo) => saved.push(repo) }));
  const panel = container.querySelector('#settings-panel-repos')!;
  const item = panel.querySelector<HTMLLIElement>('.settings-repos > li')!;
  assert.equal(item.querySelector('.settings-repo-path')?.textContent, legacyRepo.path);
  assert.deepEqual([...item.querySelectorAll('dt')].map((label) => [label.textContent, label.nextElementSibling?.textContent]), [
    ['默认分支', 'main'], ['校验命令', 'npm test'],
  ]);

  await act(() => buttonByText(item, '配置 / 切分支').click());
  const editor = panel.querySelector<HTMLFormElement>('.settings-repos > li form')!;
  const branchSelect = editor.querySelector<HTMLSelectElement>('select[name="repoEditBranch"]')!;
  assert.ok(branchSelect, '编辑时应加载并展示分支下拉框');
  assert.equal(branchSelect.value, '', '当前默认 main 时选中「默认（main）」');
  assert.match(branchSelect.textContent!, /dev（当前）/);

  await choose(branchSelect, 'dev');
  await act(() => buttonByText(editor, '保存').click());
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0], { name: 'legacy', defaultBranch: 'dev', verifyCommand: 'npm test' });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].defaultBranch, 'dev');
  assert.match(item.textContent!, /已保存仓库「legacy」/);
});

test('删除仓库调用 DELETE 并通知父组件，409 关联任务时报错提示', async (t) => {
  const calls: { method?: string }[] = [];
  let deleteStatus = 200;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    if (target === '/api/repos/repo-1' && init?.method === 'DELETE') {
      calls.push({ method: 'DELETE' });
      if (deleteStatus === 409) {
        return Response.json({ error: '该仓库下仍有关联任务，无法删除' }, { status: 409 });
      }
      return Response.json({ ok: true });
    }
    return Response.json({});
  });
  const deleted: string[] = [];
  const container = await render(t, drawer({ repos: [legacyRepo], onRepoDeleted: (id) => deleted.push(id) }));
  const panel = container.querySelector('#settings-panel-repos')!;
  const item = () => panel.querySelector<HTMLLIElement>('.settings-repos > li')!;

  // 先验证 409 报错提示。
  deleteStatus = 409;
  await act(() => buttonByText(item(), '删除').click());
  await act(() => buttonByText(item(), '确认删除').click());
  assert.equal(calls.length, 1);
  assert.equal(deleted.length, 0, '删除失败不应通知父组件');
  assert.match(item().textContent!, /该仓库下仍有关联任务/);

  // 再验证删除成功。
  deleteStatus = 200;
  await act(() => buttonByText(item(), '删除').click());
  await act(() => buttonByText(item(), '确认删除').click());
  assert.equal(calls.length, 2);
  assert.deepEqual(deleted, ['repo-1']);
});
