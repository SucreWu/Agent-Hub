import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { DB_PATH, store } from '../db.js';
import { isObject, requireOpenNotebook, siyuanBaseUrl, siyuanTaskInputDigest, SiyuanClient, SiyuanError } from '../siyuan.js';
import type { Settings, SiyuanConflictType, SiyuanTaskBinding, SiyuanTaskGroup } from '../types.js';
import { assertLocalSameOrigin, emitTaskUpdated } from './shared.js';

const SIYUAN_INTERNAL_PREFIX = 'siyuanInternal:';
const SIYUAN_GROUPS_URL = SIYUAN_INTERNAL_PREFIX + 'groupsBaseUrl';
const SIYUAN_BATCH_LIMIT = 20;
const SIYUAN_BATCH_CONCURRENCY = 3;

function isPrivateSetting(key: string): boolean {
  return key.startsWith(SIYUAN_INTERNAL_PREFIX);
}

function readSettings(body: unknown): Settings {
  if (!isObject(body)) {
    throw new SiyuanError('设置请求必须是键值对象', 400);
  }
  return Object.fromEntries(Object.entries(body).map(([key, value]) => {
    if (!key.trim() || isPrivateSetting(key) || typeof value !== 'string') {
      throw new SiyuanError('设置键必须有效，设置值必须是字符串', 400);
    }
    return [key, value];
  }));
}

function publicSettings(): Settings {
  const entries = Object.entries(store.getAllSettings());
  return Object.fromEntries(entries.filter(([key]) => !isPrivateSetting(key)));
}

type GroupEntry = { id: string; name: string };
type SyncDirection = 'push' | 'pull';
type SyncResult = {
  taskId: string;
  status: 'success' | 'skipped' | 'failed';
  message?: string;
  conflict?: true;
  conflictType?: SiyuanConflictType;
};

const siyuanTaskOperations = new Set<string>();
const notebookOperations = new Map<string, ReturnType<SiyuanClient['ensureNotebookForGroup']>>();
const batchWaiters: Array<() => void> = [];
let activeBatchItems = 0;
let updatingSiyuanSettings = false;

function parseGroupList(value: string): GroupEntry[] {
  let groups: unknown;
  try {
    groups = JSON.parse(value);
  } catch {
    throw new SiyuanError('思源分组必须是包含笔记本 ID 和名称的 JSON 数组字符串', 400);
  }
  if (!Array.isArray(groups)) throw new SiyuanError('思源分组必须是有序数组', 400);
  const seen = new Set<string>();
  return groups.map((entry) => {
    if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id.trim() || typeof entry.name !== 'string') {
      throw new SiyuanError('每个思源分组必须包含非空 ID 和字符串名称', 400);
    }
    const id = entry.id.trim();
    if (seen.has(id)) throw new SiyuanError('思源分组存在重复笔记本 ID', 400);
    seen.add(id);
    return { id, name: entry.name };
  });
}

function readSiyuanGroups(settings: Settings) {
  const baseUrl = siyuanBaseUrl(settings.siyuanUrl);
  const scope = settings[SIYUAN_GROUPS_URL];
  const groups = scope && scope !== baseUrl ? [] : parseGroupList(settings.siyuanGroups ?? '[]');
  return { baseUrl, groups };
}

function configuredGroup(settings: Settings, notebookId: string): SiyuanTaskGroup {
  const { baseUrl, groups } = readSiyuanGroups(settings);
  if (!groups.some((group) => group.id === notebookId)) {
    throw new SiyuanError('该思源笔记本未加入当前服务的已保存分组', 400);
  }
  return { baseUrl, notebookId };
}

export function resolveNewTaskGroup(notebookId: string): SiyuanTaskGroup {
  if (updatingSiyuanSettings) throw new SiyuanError('思源设置正在保存，请稍后重试', 409);
  return configuredGroup(store.getAllSettings(), notebookId);
}

export function readNotebookId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw new SiyuanError('思源笔记本 ID 必须是非空字符串或 null', 400);
  }
  return value.trim();
}

function emptySiyuanBinding(group: SiyuanTaskGroup): SiyuanTaskBinding {
  return { ...group, docId: null, pendingCreate: null, lastPushedDigest: null };
}

function replacementKey(baseUrl: string, groupId: string): string {
  return SIYUAN_INTERNAL_PREFIX + 'notebookReplacement:' + JSON.stringify([baseUrl, groupId]);
}

function resolvePushGroup(settings: Settings, binding: SiyuanTaskBinding, groups: GroupEntry[]): GroupEntry {
  let id: string | undefined = binding.notebookId;
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    const group = groups.find((entry) => entry.id === id);
    if (group) return group;
    seen.add(id);
    id = settings[replacementKey(binding.baseUrl, id)];
  }
  throw new SiyuanError('该思源笔记本未加入当前服务的已保存分组', 400);
}

async function ensurePushNotebook(client: SiyuanClient, group: GroupEntry) {
  const key = replacementKey(client.baseUrl, group.id);
  const active = notebookOperations.get(key);
  if (active) return active;

  const operation = (async () => {
    const result = await client.ensureNotebookForGroup(group);
    const { notebook, recreated } = result;
    if (recreated && notebook.id !== group.id) {
      // 并发重建其他分组时，基于最新设置更新，避免覆盖其他分组的替换结果。
      const { groups } = readSiyuanGroups(store.getAllSettings());
      const updated = groups.some((entry) => entry.id === notebook.id)
        ? groups.filter((entry) => entry.id !== group.id)
        : groups.map((entry) => entry.id === group.id ? { id: notebook.id, name: notebook.name } : entry);
      store.setSettings({
        siyuanGroups: JSON.stringify(updated),
        [SIYUAN_GROUPS_URL]: client.baseUrl,
        [key]: notebook.id,
      });
    }
    return result;
  })();
  notebookOperations.set(key, operation);
  try {
    return await operation;
  } finally {
    notebookOperations.delete(key);
  }
}

function readForce(value: unknown): boolean {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new SiyuanError('force 必须是布尔值', 400);
  }
  return value === true;
}

async function saveSettings(changes: Settings): Promise<Settings> {
  const touchesSiyuan = ['siyuanUrl', 'siyuanToken', 'siyuanGroups']
    .some((key) => Object.hasOwn(changes, key));
  if (!touchesSiyuan) {
    store.setSettings(changes);
    return publicSettings();
  }
  if (updatingSiyuanSettings || siyuanTaskOperations.size) {
    throw new SiyuanError('思源设置或任务同步操作正在进行，请稍后重试', 409, 'concurrent');
  }
  updatingSiyuanSettings = true;
  try {
    if (changes.siyuanGroups !== undefined) {
      const previous = store.getAllSettings();
      const settings = { ...previous, ...changes };
      const entries = parseGroupList(changes.siyuanGroups);
      if (entries.length) {
        const baseUrl = siyuanBaseUrl(settings.siyuanUrl);
        let groups = entries;
        try {
          const client = new SiyuanClient(settings);
          const notebooks = await client.listNotebooks();
          const byId = new Map(notebooks.map((nb) => [nb.id, nb]));
          groups = entries.map((entry) => ({ id: entry.id, name: byId.get(entry.id)?.name ?? entry.name }));
        } catch {
          // 思源暂不可达或部分笔记本已删除时，仍允许直接保存本地分组列表。
        }
        changes.siyuanGroups = JSON.stringify(groups);
        changes[SIYUAN_GROUPS_URL] = baseUrl;
      } else {
        changes.siyuanGroups = '[]';
      }
    }
    store.setSettings(changes);
    return publicSettings();
  } finally {
    updatingSiyuanSettings = false;
  }
}

export function checkSiyuanTaskBusy(id: string): void {
  if (updatingSiyuanSettings || siyuanTaskOperations.has(id)) {
    throw new SiyuanError('该任务有思源操作进行中，或思源设置正在保存，请稍后重试', 409, 'concurrent');
  }
}

async function withSiyuanTask<T>(id: string, operation: () => Promise<T>): Promise<T> {
  checkSiyuanTaskBusy(id);
  siyuanTaskOperations.add(id);
  try {
    return await operation();
  } finally {
    siyuanTaskOperations.delete(id);
  }
}

function clearUnboundGroup(id: string): void {
  // Wave 1 以没有关联行表示未分组，仅删除没有文档及待核对记录的行。
  const db = new DatabaseSync(DB_PATH);
  try {
    const result = db.prepare(`
      DELETE FROM task_siyuan
      WHERE task_id = ? AND doc_id IS NULL AND pending_create IS NULL AND pending_replacement IS NULL
    `).run(id);
    if (!result.changes) throw new SiyuanError('任务的思源关联已变更，请重新读取后操作', 409);
  } finally {
    db.close();
  }
}

async function changeTaskGroup(id: string, notebookId: string | null) {
  return withSiyuanTask(id, async () => {
    const task = store.getTask(id);
    if (!task) throw new SiyuanError('任务不存在', 404);
    const binding = store.getSiyuanBinding(id);
    if (!notebookId) {
      if (!binding) return task;
      if (binding.docId || binding.pendingCreate || binding.pendingReplacement) {
        throw new SiyuanError('有文档关联或待核对创建记录的任务不能移入未分组', 409);
      }
      clearUnboundGroup(id);
    } else {
      const settings = store.getAllSettings();
      const group = configuredGroup(settings, notebookId);
      const sameGroup = binding?.baseUrl === group.baseUrl && binding.notebookId === notebookId;
      if (!sameGroup && binding?.pendingReplacement) {
        throw new SiyuanError('请先核对重建后笔记本中的文档，再移动分组', 409, 'targetOwnership');
      }
      if (binding?.docId) {
        if (binding.baseUrl !== group.baseUrl) throw new SiyuanError('无法跨思源服务移动已绑定的文档', 409);
        const client = new SiyuanClient(settings);
        requireOpenNotebook(await client.listNotebooks(), notebookId);
        await client.moveTaskDoc(binding.docId, binding.notebookId, notebookId);
        if (sameGroup) return task;
        store.moveSiyuanTask(id, { ...binding, ...group });
      } else {
        if (sameGroup) return task;
        if (binding?.pendingCreate) throw new SiyuanError('请先核对上次思源文档创建结果，再移动分组', 409);
        store.moveSiyuanTask(id, emptySiyuanBinding(group));
      }
    }
    emitTaskUpdated(id);
    return store.getTask(id)!;
  });
}

async function syncTaskDoc(id: string, direction: SyncDirection, force = false) {
  return withSiyuanTask(id, async () => {
    const task = store.getTask(id);
    if (!task) throw new SiyuanError('任务不存在', 404);
    const settings = store.getAllSettings();
    const { baseUrl: configuredBaseUrl, groups: savedGroups } = readSiyuanGroups(settings);
    let current = store.getSiyuanBinding(id);
    if (!current) {
      if (direction === 'push' && savedGroups.length > 0) {
        current = store.bindSiyuanTask(id, emptySiyuanBinding({ baseUrl: configuredBaseUrl, notebookId: savedGroups[0].id }));
      } else {
        throw new SiyuanError('请先将任务加入思源笔记本分组', 400);
      }
    }
    const binding = current;
    if (configuredBaseUrl !== binding.baseUrl) {
      throw new SiyuanError('任务关联的思源地址与当前设置不一致', 409, 'targetOwnership');
    }
    if (direction === 'push') {
      const savedGroup = resolvePushGroup(settings, binding, savedGroups);
      const client = new SiyuanClient(settings);
      const { notebook, recreated } = await ensurePushNotebook(client, savedGroup);
      const migrating = notebook.id !== binding.notebookId;
      const replacement = binding.pendingReplacement;
      if (replacement && (!migrating || replacement.notebookId !== notebook.id)) {
        throw new SiyuanError('上次重建操作的笔记本与本次目标不一致，请先核对', 409, 'targetOwnership');
      }
      if (migrating) {
        const oldDocId = binding.docId ?? binding.pendingCreate?.docId;
        if (oldDocId && await client.getDocumentLocation(oldDocId)) {
          throw new SiyuanError('旧关联文档仍然存在，请先核对所在笔记本', 409, 'targetOwnership');
        }
      }
      const activeBinding = migrating
        ? { ...emptySiyuanBinding({ baseUrl: client.baseUrl, notebookId: notebook.id }), pendingCreate: replacement ?? null }
        : binding;
      const { docId, path, lastPushedDigest } = await client.pushTaskDoc(task, activeBinding, (pendingCreate) => {
        store.bindSiyuanTask(id, migrating
          ? { ...binding, pendingReplacement: { ...pendingCreate, notebookId: notebook.id } }
          : { ...binding, pendingCreate });
      }, { force });
      const confirmedBinding = {
        ...activeBinding, docId, lastPushedDigest, pendingCreate: null, pendingReplacement: null,
        lastPushedInputDigest: siyuanTaskInputDigest(task),
      };
      if (migrating) {
        store.moveSiyuanTask(id, confirmedBinding);
      } else {
        store.bindSiyuanTask(id, confirmedBinding);
      }
      emitTaskUpdated(id);
      return { ok: true, docId, path, notebookId: notebook.id, recreated };
    }

    configuredGroup(settings, binding.notebookId);
    const client = new SiyuanClient(settings);
    requireOpenNotebook(await client.listNotebooks(), binding.notebookId);

    if (!binding.docId) throw new SiyuanError('该任务尚未关联思源文档', 404);
    const doc = await client.pullTaskDoc(binding.docId, binding.notebookId);
    const snapshot = store.saveSiyuanSnapshot(id, binding, doc);
    if (!snapshot) throw new SiyuanError('任务的思源关联已变更，请重新拉取', 409, 'concurrent');
    emitTaskUpdated(id);
    return { ok: true, ...snapshot };
  });
}

async function withBatchSlot<T>(operation: () => Promise<T>): Promise<T> {
  if (activeBatchItems < SIYUAN_BATCH_CONCURRENCY) {
    activeBatchItems++;
  } else {
    await new Promise<void>((start) => { batchWaiters.push(start); });
  }
  try {
    return await operation();
  } finally {
    const startNext = batchWaiters.shift();
    if (startNext) startNext();
    else activeBatchItems--;
  }
}

async function batchSync(body: unknown) {
  if (!isObject(body) || typeof body.repoId !== 'string' || !body.repoId.trim() ||
      (body.direction !== 'push' && body.direction !== 'pull') ||
      !Array.isArray(body.taskIds) || body.taskIds.length > SIYUAN_BATCH_LIMIT ||
      !body.taskIds.every((id) => typeof id === 'string' && id.trim())) {
    throw new SiyuanError('批量同步需要仓库 ID、push 或 pull 方向及最多 20 个任务 ID', 400);
  }
  const { repoId, direction } = body;
  const force = readForce(body.force);
  if (force && direction === 'pull') throw new SiyuanError('批量拉取不支持强制推送', 400);
  if (!store.getRepo(repoId)) throw new SiyuanError('仓库不存在', 404);
  const ids = [...new Set<string>(body.taskIds.map((id: string) => id.trim()))];
  const results = await Promise.all(ids.map((taskId) => withBatchSlot(async (): Promise<SyncResult> => {
    const task = store.getTask(taskId);
    if (task?.repoId !== repoId) {
      return { taskId, status: 'failed', message: '任务不存在或不属于指定仓库' };
    }
    if (!task.siyuanNotebookId) {
      if (direction === 'push') {
        const { groups } = readSiyuanGroups(store.getAllSettings());
        if (groups.length === 0) {
          return { taskId, status: 'skipped', message: '尚未配置思源笔记本分组' };
        }
      } else {
        return { taskId, status: 'skipped', message: '任务未加入思源笔记本分组' };
      }
    }
    try {
      await syncTaskDoc(taskId, direction, force);
      return { taskId, status: 'success' };
    } catch (error) {
      const message = error instanceof SiyuanError ? error.message : '思源同步无法保存，请稍后重试';
      return error instanceof SiyuanError && error.statusCode === 409
        ? { taskId, status: 'failed', message, conflict: true, conflictType: error.conflictType ?? 'targetOwnership' }
        : { taskId, status: 'failed', message };
    }
  })));
  return { results };
}

export function registerSiyuanRoutes(settingsApi: FastifyInstance): void {
  settingsApi.addHook('onRequest', async (req, reply) =>
    assertLocalSameOrigin(req, reply, '仅允许从本机同源访问设置和思源同步接口'));

  settingsApi.setErrorHandler((error, _req, reply) => {
    if (!(error instanceof SiyuanError)) throw error;
    const conflict = error.statusCode === 409 ? { conflict: true, conflictType: error.conflictType ?? 'targetOwnership' } : {};
    return reply.code(error.statusCode).send({ ok: false, error: error.message, ...conflict });
  });

  settingsApi.get('/api/settings', async () => publicSettings());
  settingsApi.put('/api/settings', async (req) => saveSettings(readSettings(req.body)));

  settingsApi.post('/api/siyuan/test', async (req) => {
    const overrides = req.body === undefined ? {} : readSettings(req.body);
    const client = new SiyuanClient({ ...store.getAllSettings(), ...overrides });
    return { ok: true, ...await client.testConnection() };
  });

  settingsApi.get('/api/siyuan/groups', async () => readSiyuanGroups(store.getAllSettings()));

  settingsApi.post('/api/siyuan/groups/discover', async (req) => {
    if (req.body !== undefined && !isObject(req.body)) {
      throw new SiyuanError('发现思源分组请求必须是键值对象', 400);
    }
    const body = req.body ?? {};
    const { siyuanUrl, siyuanToken } = body;
    if (Object.keys(body).some((key) => key !== 'siyuanUrl' && key !== 'siyuanToken') ||
        (siyuanUrl !== undefined && typeof siyuanUrl !== 'string') ||
        (siyuanToken !== undefined && typeof siyuanToken !== 'string')) {
      throw new SiyuanError('发现思源分组仅接受字符串类型的 siyuanUrl 和 siyuanToken', 400);
    }
    const saved = store.getAllSettings();
    if (siyuanUrl !== undefined && siyuanToken === undefined &&
        siyuanBaseUrl(siyuanUrl) !== siyuanBaseUrl(saved.siyuanUrl)) {
      throw new SiyuanError('更改思源 API 地址时请同时提供对应的 API Token', 400);
    }
    const client = new SiyuanClient({
      siyuanUrl: siyuanUrl ?? saved.siyuanUrl,
      siyuanToken: siyuanToken ?? saved.siyuanToken,
    });
    const notebooks = await client.listNotebooks();
    const groups = notebooks.filter((nb) => !nb.closed).map((nb) => ({ id: nb.id, name: nb.name }));
    return { baseUrl: client.baseUrl, groups };
  });
  settingsApi.post('/api/siyuan/batchSync', async (req) => batchSync(req.body));

  settingsApi.patch<{ Params: { id: string } }>('/api/tasks/:id/siyuanGroup', async (req) => {
    if (!isObject(req.body) || !Object.hasOwn(req.body, 'siyuanNotebookId')) {
      throw new SiyuanError('请提供思源笔记本 ID 或 null', 400);
    }
    return changeTaskGroup(req.params.id, readNotebookId(req.body.siyuanNotebookId));
  });

  settingsApi.post<{ Params: { id: string } }>('/api/tasks/:id/siyuan/push', async (req) => {
    if (req.body !== undefined && !isObject(req.body)) {
      throw new SiyuanError('推送请求必须是键值对象', 400);
    }
    return syncTaskDoc(req.params.id, 'push', readForce(req.body?.force));
  });

  settingsApi.post<{ Params: { id: string } }>('/api/tasks/:id/siyuan/pull', async (req) => {
    if (isObject(req.body) && readForce(req.body.force)) throw new SiyuanError('拉取不支持强制推送', 400);
    return syncTaskDoc(req.params.id, 'pull');
  });

  settingsApi.get<{ Params: { id: string } }>('/api/tasks/:id/siyuan/document', async (req, reply) => {
    if (!store.getTask(req.params.id)) throw new SiyuanError('任务不存在', 404);
    return reply.type('application/json').send(store.getSiyuanSnapshot(req.params.id));
  });
}
