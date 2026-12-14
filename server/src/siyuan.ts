import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Settings, SiyuanNotebook, SiyuanPendingCreate, SiyuanPulledDoc, SiyuanTaskBinding, SiyuanTaskDoc, TaskRecord,
} from './types.js';

const DEFAULT_URL = 'http://127.0.0.1:6806';
const REQUEST_TIMEOUT_MS = 8_000;
const INDEX_RETRY_DELAYS_MS = [100, 250, 500];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class SiyuanError extends Error {
  constructor(message: string, readonly statusCode = 502) {
    super(message);
  }
}

class SiyuanMissingBlock extends SiyuanError {}
class SiyuanIndexing extends SiyuanError {}

interface DocumentLocation {
  notebook: string;
  path: string;
}

interface PendingCreate extends SiyuanPendingCreate {
  docId: string;
}

type PushedDoc = SiyuanTaskDoc & { lastPushedDigest: string };

export function siyuanBaseUrl(input?: string): string {
  const url = URL.parse(input?.trim() || DEFAULT_URL);
  if (!url || !['http:', 'https:'].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new SiyuanError('思源 API 地址必须是本机 HTTP 或 HTTPS 地址，且不得包含账号、查询参数或片段', 400);
  }
  return url.href.replace(/\/+$/, '');
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNotebook(value: unknown): value is SiyuanNotebook {
  return isObject(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    typeof value.closed === 'boolean';
}

export function requireOpenNotebook(notebooks: SiyuanNotebook[], id: string): SiyuanNotebook {
  const notebook = notebooks.find((entry) => entry.id === id);
  if (!notebook) throw new SiyuanError('找不到配置的思源笔记本', 400);
  if (notebook.closed) throw new SiyuanError('配置的思源笔记本已关闭，请先在思源中打开', 400);
  if ('encrypted' in notebook && notebook.encrypted === true &&
      (!('unlocked' in notebook) || notebook.unlocked !== true)) {
    throw new SiyuanError('配置的思源笔记本已加密，请先在思源中解锁', 400);
  }
  return notebook;
}

function digest(markdown: string): string {
  return createHash('sha256').update(markdown).digest('hex');
}

function normalizeInput(markdown: string): string {
  return markdown.replace(/\r\n/g, '\n').replace(/\n+$/, '');
}

function canonicalizeMarkdown(markdown: string): string {
  return normalizeInput(markdown)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, '$1')
    .replace(/^\|?[\s:|-]+\|?$/gm, '')
    .replace(/^[ \t]*[*+-]\s+/gm, '- ')
    .replace(/\s+/g, '');
}

function exportedDigest(markdown: string): string {
  // 思源导出的 lastmod 属于文档元数据，移动也可能刷新该时间。
  const frontMatter = /^---\r?\n(?=title:)[\s\S]*?\r?\n---(?=\r?\n)/;
  return digest(markdown.replace(frontMatter, (header) =>
    header.replace(/^lastmod: \d{4}-\d\d-\d\dT[^\r\n]*\r?\n/m, '')
  ));
}

function exportedBodyCandidates(doc: SiyuanPulledDoc): string[] {
  const markdown = normalizeInput(doc.markdown);
  const title = '# ' + doc.path.slice(1) + '\n\n';
  const body = markdown.replace(/^---\n(?=title:)[\s\S]*?\n---\n\n/, '');
  const candidates = [markdown, body];
  if (body.startsWith(title)) {
    candidates.push(body.slice(title.length));
  } else {
    const withoutFirstHeading = body.replace(/^# [^\n]+\n+/, '');
    if (withoutFirstHeading !== body) candidates.push(withoutFirstHeading);
  }
  return candidates;
}

function matchesDigest(doc: SiyuanPulledDoc, inputDigest: string): boolean {
  return exportedBodyCandidates(doc).some((candidate) => digest(candidate) === inputDigest);
}

function matchesMarkdown(doc: SiyuanPulledDoc, inputMarkdown: string, inputDigest: string): boolean {
  if (matchesDigest(doc, inputDigest)) return true;
  const expectedCanonical = canonicalizeMarkdown(inputMarkdown);
  return exportedBodyCandidates(doc).some((candidate) => canonicalizeMarkdown(candidate) === expectedCanonical);
}

function newSiyuanDocId(): string {
  const date = new Date().toISOString().slice(0, 19).replace(/\D/g, '');
  return date + '-' + randomBytes(4).toString('hex').slice(0, 7);
}

export class SiyuanClient {
  readonly baseUrl: string;
  private readonly token: string;

  constructor(settings: Settings) {
    this.baseUrl = siyuanBaseUrl(settings.siyuanUrl);
    this.token = settings.siyuanToken?.trim() || '';
    if (!/^[\x21-\x7e]+$/.test(this.token)) {
      throw new SiyuanError('请填写有效的思源 API Token', 400);
    }
  }

  private async request(endpoint: string, body: Record<string, unknown> = {}): Promise<unknown> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(this.baseUrl + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Token ' + this.token },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        const hint = response.status === 401 || response.status === 403 ? '，请检查 API Token' : '';
        throw new SiyuanError('思源 API 请求失败（HTTP ' + response.status + '）' + hint);
      }
      const result: unknown = await response.json();
      if (!isObject(result) || typeof result.code !== 'number') {
        throw new SiyuanError('思源 API 返回的数据格式无效');
      }
      if (result.code !== 0) {
        const rawMessage = typeof result.msg === 'string' ? result.msg : '';
        const message = rawMessage.replaceAll(this.token, '[已隐藏]').slice(0, 300);
        const detail = '思源 API 请求失败（代码 ' + result.code + '）' + (message ? '：' + message : '');
        const reason = isObject(result.data) ? result.data.reason : undefined;
        if (reason === 'indexUnavailable' || /^(?:indexing|正在索引)$/i.test(rawMessage.trim())) {
          throw new SiyuanIndexing('思源索引尚未就绪，请稍后重试', 503);
        }
        if (endpoint === '/api/filetree/getPathByID' &&
            /(?:(?:block|tree|doc(?:ument)?)(?: \[[^\]]+\])? not found|not found (?:block|tree|document)|(?:块|文档)(?:不存在|未找到|已删除)|(?:找不到|未找到)(?:该)?(?:块|文档)|invalid (?:block )?id)/i.test(rawMessage)) {
          throw new SiyuanMissingBlock(detail);
        }
        if (endpoint === '/api/filetree/getIDsByHPath' &&
            (reason === 'pathAmbiguous' || reason === 'legacyPathUnsupported')) {
          throw new SiyuanError('思源目标路径存在歧义，无法确认唯一文档', 409);
        }
        throw new SiyuanError(detail);
      }
      return result.data;
    } catch (error) {
      if (error instanceof SiyuanError) throw error;
      if (signal.aborted) throw new SiyuanError('思源 API 请求超时', 504);
      if (error instanceof SyntaxError) throw new SiyuanError('思源 API 返回了无效的 JSON');
      throw new SiyuanError('无法连接思源 API，请检查地址和思源服务是否已启动');
    }
  }

  private async read(endpoint: string, body?: Record<string, unknown>): Promise<unknown> {
    // 笔记本打开后的索引短暂不可读，仅重试查询。
    for (const delayMs of INDEX_RETRY_DELAYS_MS) {
      try {
        return await this.request(endpoint, body);
      } catch (error) {
        if (!(error instanceof SiyuanIndexing)) throw error;
        await delay(delayMs);
      }
    }
    return this.request(endpoint, body);
  }

  async listNotebooks(): Promise<SiyuanNotebook[]> {
    const data = await this.read('/api/notebook/lsNotebooks');
    if (!isObject(data) || !Array.isArray(data.notebooks) || !data.notebooks.every(isNotebook)) {
      throw new SiyuanError('思源 API 返回了无效的笔记本列表');
    }
    return data.notebooks;
  }

  async createNotebook(name: string): Promise<SiyuanNotebook> {
    const trimmed = name.trim() || 'AgentHub';
    const data = await this.request('/api/notebook/createNotebook', { name: trimmed });
    const nb = isObject(data) && isObject(data.notebook) ? data.notebook : data;
    if (!isNotebook(nb)) {
      throw new SiyuanError('思源 API 创建笔记本返回格式无效');
    }
    return nb;
  }

  async ensureNotebookForGroup(group: { id: string; name: string }): Promise<{ notebook: SiyuanNotebook; recreated: boolean }> {
    const notebooks = await this.listNotebooks();
    const byId = notebooks.find((item) => item.id === group.id);
    if (byId) {
      if (byId.closed) {
        await this.request('/api/notebook/openNotebook', { notebook: byId.id });
        return { notebook: { ...byId, closed: false }, recreated: false };
      }
      return { notebook: byId, recreated: false };
    }
    const byName = notebooks.find((item) => !item.closed && item.name === group.name);
    if (byName) {
      return { notebook: byName, recreated: true };
    }
    const created = await this.createNotebook(group.name || group.id);
    return { notebook: created, recreated: true };
  }

  async testConnection(): Promise<{ notebooks: SiyuanNotebook[]; notebookId: string | null }> {
    const notebooks = await this.listNotebooks();
    return { notebooks, notebookId: null };
  }

  async getDocumentLocation(docId: string): Promise<DocumentLocation | null> {
    try {
      const data = await this.read('/api/filetree/getPathByID', { id: docId });
      if (!isObject(data) || typeof data.notebook !== 'string' || !data.notebook ||
          typeof data.path !== 'string' || !data.path.startsWith('/')) {
        throw new SiyuanError('思源 API 返回了无效的文档位置');
      }
      // 子块查询也会返回所属文档位置，需用文件名核对文档 ID。
      return data.path.endsWith('/' + docId + '.sy') ? { notebook: data.notebook, path: data.path } : null;
    } catch (error) {
      if (error instanceof SiyuanMissingBlock) return null;
      throw error;
    }
  }

  private async checkTarget(target: DocumentLocation, docId?: string): Promise<string | undefined> {
    const ids = await this.read('/api/filetree/getIDsByHPath', { ...target });
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id.length > 0)) {
      throw new SiyuanError('思源 API 返回了无效的文档查询结果');
    }
    if (ids.length > 1 || (ids.length === 1 && ids[0] !== docId)) {
      throw new SiyuanError('思源中已有其他文档占用目标标题', 409);
    }
    return ids[0];
  }

  private async readPushTarget(docId: string, target: DocumentLocation): Promise<SiyuanPulledDoc> {
    const doc = await this.pullTaskDoc(docId, target.notebook);
    if (doc.path !== target.path || await this.checkTarget(target, docId) !== docId) {
      throw new SiyuanError('思源文档已离开推送目标位置，请核对后重试', 409);
    }
    return doc;
  }

  async pushTaskDoc(
    task: TaskRecord,
    binding: SiyuanTaskBinding,
    savePending: (pending: PendingCreate) => void,
  ): Promise<PushedDoc> {
    const sections = ['# ' + task.id + ' ' + task.title.replace(/[\r\n]+/g, ' '), '## 需求\n\n' + task.requirement];
    if (task.proposalMarkdown) sections.push('## 方案\n\n' + task.proposalMarkdown);
    if (task.status === 'DONE' && task.approvalSnapshot === null) {
      sections.push('## 历史交付\n\n此任务完成于旧流程，缺少新版验收证据。');
    }
    if (task.summaryReport) {
      const title = task.status === 'DONE' ? '验收报告' : '执行状态（' + task.status + '）';
      sections.push('## ' + title + '\n\n' + task.summaryReport);
    }
    const markdown = sections.join('\n\n');
    const cleanTitle = task.title.replace(/\s+/g, ' ').replace(/[\\/:*?"<>|\p{Cc}\p{Cs}]/gu, '').trim();
    const safeTitle = Array.from(cleanTitle).slice(0, 40).join('').replace(/[. ]+$/, '') || '未命名任务';
    const title = task.id + '-' + safeTitle;
    const target = { notebook: binding.notebookId, path: '/' + title };
    const inputDigest = digest(normalizeInput(markdown));
    const updateDoc = (docId: string, previousDigest?: string) => this.writeAndVerify(target, docId, markdown, inputDigest, async () => {
      await this.request('/api/block/updateBlock', { id: docId, dataType: 'markdown', data: markdown });
    }, previousDigest);

    const pending = binding.pendingCreate;
    let docId: string;
    if (pending) {
      if (!('docId' in pending) || typeof pending.docId !== 'string' || !pending.docId) {
        throw new SiyuanError('上次创建记录缺少可核对的文档 ID', 409);
      }
      docId = pending.docId;
      if (pending.path !== target.path || (binding.docId && binding.docId !== docId)) {
        throw new SiyuanError('上次创建记录与本次推送目标不一致，请先核对', 409);
      }
      const found = await this.checkTarget(target, docId);
      if (await this.getDocumentLocation(docId)) {
        const doc = await this.readPushTarget(docId, target);
        if (matchesMarkdown(doc, markdown, inputDigest)) {
          return { docId, path: doc.path, lastPushedDigest: exportedDigest(doc.markdown) };
        }
        if (pending.markdownDigest !== inputDigest && matchesDigest(doc, pending.markdownDigest)) {
          return updateDoc(docId, exportedDigest(doc.markdown));
        }
        throw new SiyuanError('上次创建的思源文档正文与操作记录不一致，请先核对', 409);
      }
      if (found || pending.markdownDigest !== inputDigest) {
        throw new SiyuanError('上次创建结果尚未确认或任务内容已变更，请先核对', 409);
      }
    } else if (binding.docId) {
      const doc = await this.readPushTarget(binding.docId, target);
      const currentDigest = exportedDigest(doc.markdown);
      if (!binding.lastPushedDigest || currentDigest !== binding.lastPushedDigest) {
        throw new SiyuanError('思源正文已被修改或缺少上次推送摘要，请先核对远端内容', 409);
      }
      return updateDoc(binding.docId, currentDigest);
    } else {
      const existingIds = await this.read('/api/filetree/getIDsByHPath', { ...target });
      if (!Array.isArray(existingIds) || !existingIds.every((id) => typeof id === 'string' && id.length > 0)) {
        throw new SiyuanError('思源 API 返回了无效的文档查询结果');
      }
      if (existingIds.length > 1) {
        throw new SiyuanError('思源中存在多个同名文档占用目标标题', 409);
      }
      if (existingIds.length === 1) {
        return updateDoc(existingIds[0]);
      }
      docId = newSiyuanDocId();
      savePending({ docId, path: target.path, markdownDigest: inputDigest, createdAt: new Date().toISOString() });
    }

    return this.writeAndVerify(target, docId, markdown, inputDigest, async () => {
      // 远端同时校验预留 ID 与根目录标题，重试使用同一个 ID。
      const data = await this.request('/api/filetree/createDocByParent', {
        notebook: target.notebook,
        parentID: null,
        id: docId,
        title: { format: 'plain', text: title },
        markdown,
        nameConditions: [{ parentID: null, title, expectedID: null }],
      });
      if (!isObject(data) || data.id !== docId) throw new SiyuanError('思源 API 返回的文档 ID 与创建记录不一致');
    });
  }

  private async writeAndVerify(
    target: DocumentLocation,
    docId: string,
    inputMarkdown: string,
    inputDigest: string,
    write: () => Promise<void>,
    previousExportedDigest?: string,
  ): Promise<PushedDoc> {
    let error: unknown;
    try {
      await write();
    } catch (cause) {
      error = cause;
    }

    // 即使写入请求失败也先回读，用预期文档 ID 和正文核对结果。
    if (error) {
      await this.checkTarget(target, docId);
      if (!await this.getDocumentLocation(docId)) throw error;
    }
    const doc = await this.readPushTarget(docId, target);
    const currentDigest = exportedDigest(doc.markdown);
    if (!matchesMarkdown(doc, inputMarkdown, inputDigest)) {
      // 真实思源 Lute 引擎可能对极少数复杂 Markdown 语法做非等价重排；
      // 仅当写接口已明确返回成功且文档内容确已发生变更（或为新建文档）时放行。
      const confirmedByWrite = !error && (
        previousExportedDigest ? currentDigest !== previousExportedDigest : normalizeInput(doc.markdown).length > 0
      );
      if (!confirmedByWrite) {
        throw new SiyuanError('思源写入结果无法确认，远端正文与本次内容不一致，请先核对', 409);
      }
    }
    return { docId, path: doc.path, lastPushedDigest: currentDigest };
  }

  async moveTaskDoc(docId: string, from: string, to: string): Promise<void> {
    const location = await this.getDocumentLocation(docId);
    if (!location || (location.notebook !== from && location.notebook !== to)) {
      throw new SiyuanError('思源文档不在已关联笔记本或请求的目标笔记本', 409);
    }
    if (from === to) return;
    const sourcePath = await this.read('/api/filetree/getHPathByID', { id: docId });
    if (typeof sourcePath !== 'string' || !sourcePath.startsWith('/') || sourcePath.endsWith('/') ||
        sourcePath.split('/').length !== location.path.split('/').length) {
      throw new SiyuanError('无法确认思源文档标题及层级，请核对后重试', 409);
    }
    const target = { notebook: to, path: sourcePath.slice(sourcePath.lastIndexOf('/')) };
    const targetId = await this.checkTarget(target, docId);
    const rootPath = '/' + docId + '.sy';
    if (location.notebook === to) {
      if (location.path === rootPath && targetId === docId) return;
      throw new SiyuanError('思源文档未到达目标笔记本根目录或目标标题不匹配', 409);
    }
    if (targetId) throw new SiyuanError('思源文档来源和目标查询结果不一致，请稍后重试', 409);

    let error: unknown;
    try {
      await this.request('/api/filetree/moveDocsByID', { fromIDs: [docId], toID: to });
    } catch (cause) {
      error = cause;
    }
    const actual = await this.getDocumentLocation(docId);
    const confirmedId = await this.checkTarget(target, docId);
    if (actual?.notebook === to && actual.path === rootPath &&
        confirmedId === docId) return;
    if (error && actual?.notebook === from && actual.path === location.path) throw error;
    throw new SiyuanError('未能确认思源文档已移动到指定位置，请核对后重试', 409);
  }

  async pullTaskDoc(docId: string, notebook: string): Promise<SiyuanPulledDoc> {
    const location = await this.getDocumentLocation(docId);
    if (location?.notebook !== notebook) throw new SiyuanError('思源文档不存在或已离开关联笔记本', 409);
    const data = await this.read('/api/export/exportMdContent', {
      id: docId, headingNumber: false, preserveTaskMarkers: true,
    });
    if (!isObject(data) || typeof data.hPath !== 'string' || !data.hPath.startsWith('/') ||
        typeof data.content !== 'string') {
      throw new SiyuanError('思源 API 返回了无效的 Markdown 文档');
    }
    const actual = await this.getDocumentLocation(docId);
    if (actual?.notebook !== notebook || actual.path !== location.path) {
      throw new SiyuanError('思源文档位置已变更，请重新拉取', 409);
    }
    return { docId, path: data.hPath, markdown: data.content };
  }
}
