import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { HUB_ROOT, RepoStoreError, store } from '../db.js';
import { gitExec, inspectRepoDirectory, listLocalBranches, validateLocalBranchName } from '../git.js';
import { hubEvents } from '../orchestrator.js';
import { isObject } from '../siyuan.js';
import { pickLocalDirectory, SystemDialogError, type PickLocalDirectoryOptions } from '../systemDialog.js';
import type { RepoBranchesPayload, RepoInspectPayload, RepoRecord } from '../types.js';
import { assertLocalSameOrigin, CreateInputError, readCreateBody, readNonBlank, readOptionalString } from './shared.js';

async function readRepoInput(value: unknown): Promise<Parameters<typeof store.createRepo>[0]> {
  const body = readCreateBody(value);
  const id = readOptionalString(body.id, 'id');
  const name = readNonBlank(body.name, 'name');
  const repoPath = readNonBlank(body.path, 'path');
  const defaultBranch = readOptionalString(body.defaultBranch, 'defaultBranch');
  const verifyCommand = readOptionalString(body.verifyCommand, 'verifyCommand');
  let isDirectory: boolean;
  try {
    isDirectory = fs.statSync(repoPath).isDirectory();
  } catch {
    throw new CreateInputError('path 指定的目录不存在或无法访问');
  }
  if (!isDirectory) throw new CreateInputError('path 必须指向目录');

  if (defaultBranch) {
    const invalidBranch = 'defaultBranch 必须是合法的 Git 分支名';
    if (defaultBranch === 'HEAD' || defaultBranch.startsWith('-') || defaultBranch.includes('\0')) {
      throw new CreateInputError(invalidBranch);
    }
    try {
      // 检查完整引用，避免 Git 将 @{-1} 等写法解析为历史分支。
      await gitExec(HUB_ROOT, ['check-ref-format', `refs/heads/${defaultBranch}`]);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 1) throw error;
      throw new CreateInputError(invalidBranch);
    }
  }
  return { id, name, path: repoPath, defaultBranch: defaultBranch || 'main', verifyCommand };
}

function emitReposUpdated(): void {
  hubEvents.emit('event', { type: 'repos_updated', payload: store.listRepos(), ts: new Date().toISOString() });
}

function normalizeRepoPath(repoPath: string): string {
  const resolved = path.resolve(repoPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function validateRepoBranch(branch: string): Promise<string> {
  try {
    return await validateLocalBranchName(branch);
  } catch (error) {
    throw new RepoStoreError(error instanceof Error ? error.message : String(error), 400);
  }
}

export interface RepoRouteOptions {
  pickDirectory?: (options?: Pick<PickLocalDirectoryOptions, 'initialPath' | 'signal'>) => Promise<string | null>;
}

export function registerRepoRoutes(app: FastifyInstance, options: RepoRouteOptions = {}): void {
  const pickDirectory = options.pickDirectory ?? pickLocalDirectory;

  app.get('/api/repos', async () => store.listRepos());
  app.post('/api/repos/pick-directory', {
    onRequest: async (req, reply) => assertLocalSameOrigin(req, reply, '仅允许从本机同源唤起系统目录选择器'),
  }, async (req, reply) => {
    const body = req.body;
    let initialPath: string | undefined;
    if (body !== undefined && body !== '') {
      if (!isObject(body)) {
        return reply.code(400).send({ error: '请求体必须是 JSON 对象' });
      }
      if (body.initialPath !== undefined) {
        if (typeof body.initialPath !== 'string') {
          return reply.code(400).send({ error: 'initialPath 必须是字符串' });
        }
        initialPath = body.initialPath;
      }
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    if (reply.raw.destroyed) cancel();
    try {
      const selectedPath = await pickDirectory({ initialPath, signal: controller.signal });
      if (selectedPath === null) {
        return { cancelled: true, path: null };
      }
      return { cancelled: false, path: selectedPath };
    } catch (error) {
      if (error instanceof SystemDialogError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      throw error;
    } finally {
      reply.raw.off('close', cancel);
    }
  });
  app.post('/api/repos/inspect', {
    onRequest: async (req, reply) => assertLocalSameOrigin(req, reply, '仅允许从本机同源探测仓库目录'),
  }, async (req, reply) => {
    const body = req.body;
    if (!isObject(body) || typeof body.path !== 'string' || !body.path.trim()) {
      return reply.code(400).send({ error: '请填写目录路径' });
    }
    try {
      const result = await inspectRepoDirectory(body.path);
      const added = new Set(store.listRepos().map((repo) => normalizeRepoPath(repo.path)));
      const payload: RepoInspectPayload = {
        ...result,
        repos: result.repos.map((repo) => ({ ...repo, alreadyAdded: added.has(normalizeRepoPath(repo.path)) })),
      };
      return payload;
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string } }>('/api/repos/:id/branches', async (req, reply) => {
    const repo = store.getRepo(req.params.id);
    if (!repo) return reply.code(404).send({ error: '找不到受管仓库' });
    const payload: RepoBranchesPayload = {
      repoId: repo.id,
      defaultBranch: repo.defaultBranch,
      ...(await listLocalBranches(repo.path)),
    };
    return payload;
  });

  app.post('/api/repos', async (req) => {
    const input = await readRepoInput(req.body);
    const repo = store.createRepo({
      ...input,
      id: input.id || `repo-${randomUUID()}`,
    });
    emitReposUpdated();
    return repo;
  });

  app.patch<{ Params: { id: string } }>('/api/repos/:id', async (req, reply) => {
    const body = req.body;
    if (!isObject(body) || Object.entries(body).some(([key, value]) =>
      !['name', 'defaultBranch', 'verifyCommand'].includes(key) || typeof value !== 'string')) {
      return reply.code(400).send({ error: '仅允许更新字符串类型的仓库名称、默认分支和校验命令' });
    }
    const patch = body as Pick<Partial<RepoRecord>, 'name' | 'defaultBranch' | 'verifyCommand'>;
    const defaultBranch = patch.defaultBranch?.trim() ? await validateRepoBranch(patch.defaultBranch) : patch.defaultBranch;
    const repo = store.updateRepo(req.params.id, { ...patch, defaultBranch });
    emitReposUpdated();
    return repo;
  });

  app.delete<{ Params: { id: string } }>('/api/repos/:id', async (req) => {
    store.deleteRepo(req.params.id);
    emitReposUpdated();
    return { ok: true };
  });
}
