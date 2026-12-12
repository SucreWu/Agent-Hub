import assert from 'node:assert/strict';
import type { ExecFileException, ExecFileOptions } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import { pickLocalDirectory, SystemDialogError, type ExecFileFn } from '../src/systemDialog.js';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'hub-repo-picker-'));
const originalDataDir = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = dataDir;

const { db } = await import('../src/db.js');
const { registerRepoRoutes } = await import('../src/routes/repos.js');

let pickerImpl: (options?: { initialPath?: string; signal?: AbortSignal }) => Promise<string | null> = async () => null;
const app = Fastify({ logger: false });

before(async () => {
  registerRepoRoutes(app, {
    pickDirectory: (options) => pickerImpl(options),
  });
  await app.ready();
});

after(async () => {
  await app.close();
  db.close();
  if (originalDataDir === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

test('POST /api/repos/pick-directory 拒绝跨源和非本机 Host 请求（403）', async () => {
  let called = false;
  pickerImpl = async () => {
    called = true;
    return 'D:\\repos\\should-not-run';
  };

  const crossOrigin = await app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: { host: '127.0.0.1:3890', origin: 'https://evil.example' },
    payload: {},
  });
  assert.equal(crossOrigin.statusCode, 403);
  assert.deepEqual(crossOrigin.json(), { ok: false, error: '仅允许从本机同源唤起系统目录选择器' });

  const nonLocalHost = await app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: { host: 'hub.example:3890' },
  });
  assert.equal(nonLocalHost.statusCode, 403);
  assert.equal(called, false);
});

test('POST /api/repos/pick-directory 支持空请求体与带 initialPath 正常选中返回 200', async () => {
  const received: Array<string | undefined> = [];
  pickerImpl = async (options) => {
    received.push(options?.initialPath);
    return 'D:\\repos\\demo-repo';
  };

  const localHeaders = { host: '127.0.0.1:3890', origin: 'http://127.0.0.1:3890' };

  const emptyBodyRes = await app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: localHeaders,
  });
  assert.equal(emptyBodyRes.statusCode, 200, emptyBodyRes.body);
  assert.deepEqual(emptyBodyRes.json(), { cancelled: false, path: 'D:\\repos\\demo-repo' });
  assert.equal(emptyBodyRes.headers['cache-control'], 'no-store');

  const withInitialRes = await app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: localHeaders,
    payload: { initialPath: 'D:\\repos' },
  });
  assert.equal(withInitialRes.statusCode, 200, withInitialRes.body);
  assert.deepEqual(withInitialRes.json(), { cancelled: false, path: 'D:\\repos\\demo-repo' });

  assert.deepEqual(received, [undefined, 'D:\\repos']);
});

test('POST /api/repos/pick-directory 用户取消时返回 200 cancelled=true', async () => {
  pickerImpl = async () => null;

  const res = await app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: { host: 'localhost:3890', origin: 'http://localhost:3890' },
    payload: {},
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { cancelled: true, path: null });
});

test('POST /api/repos/pick-directory 校验非法请求体和非法 initialPath 返回 400', async () => {
  let called = false;
  pickerImpl = async () => {
    called = true;
    return null;
  };

  const localHeaders = { host: '127.0.0.1:3890', origin: 'http://127.0.0.1:3890' };
  const invalidPayloads: unknown[] = [
    [],
    { initialPath: 123 },
    { initialPath: null },
    { initialPath: true },
    { initialPath: ['D:\\repos'] },
    { initialPath: { dir: 'D:\\repos' } },
  ];

  for (const payload of invalidPayloads) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/repos/pick-directory',
      headers: localHeaders,
      payload: payload as Record<string, unknown>,
    });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    assert.equal(typeof res.json().error, 'string');
  }

  const stringPayload = await app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: { ...localHeaders, 'content-type': 'application/json' },
    payload: '"not-an-object"',
  });
  assert.equal(stringPayload.statusCode, 400);
  assert.equal(typeof stringPayload.json().error, 'string');
  assert.equal(called, false);
});

test('POST /api/repos/pick-directory 并发调用返回 409 且透传 SystemDialogError 状态码', async () => {
  let finishDialog: (() => void) | null = null;
  const deferredExec = ((
    _file: string,
    _args: readonly string[] | undefined,
    _options: ExecFileOptions | undefined,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ) => {
    finishDialog = () => callback(null, 'D:\\repos\\picked\r\n', '');
    return {} as ReturnType<ExecFileFn>;
  }) as unknown as ExecFileFn;

  pickerImpl = (options) => pickLocalDirectory({
    initialPath: options?.initialPath,
    platform: 'win32',
    exec: deferredExec,
    fsStat: async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });

  const localHeaders = { host: '127.0.0.1:3890', origin: 'http://127.0.0.1:3890' };
  const firstReq = app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: localHeaders,
    payload: {},
  });

  await new Promise((resolve) => setImmediate(resolve));
  const secondRes = await app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: localHeaders,
    payload: {},
  });
  assert.equal(secondRes.statusCode, 409, secondRes.body);
  assert.deepEqual(secondRes.json(), { error: '已有系统目录选择窗口打开，请先完成选择或取消' });

  assert.ok(finishDialog);
  finishDialog();
  const firstRes = await firstReq;
  assert.equal(firstRes.statusCode, 200, firstRes.body);
  assert.deepEqual(firstRes.json(), { cancelled: false, path: 'D:\\repos\\picked' });

  pickerImpl = async () => {
    throw new SystemDialogError('当前 Linux 环境未安装 zenity 或 kdialog，请直接粘贴本地目录路径', 501);
  };
  const unsupportedRes = await app.inject({
    method: 'POST',
    url: '/api/repos/pick-directory',
    headers: localHeaders,
  });
  assert.equal(unsupportedRes.statusCode, 501);
  assert.deepEqual(unsupportedRes.json(), {
    error: '当前 Linux 环境未安装 zenity 或 kdialog，请直接粘贴本地目录路径',
  });
});

test('网络请求断开时取消目录选择器', { timeout: 10_000 }, async () => {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  pickerImpl = ({ signal } = {}) => {
    assert.ok(signal);
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
    started.resolve();
    return cancelled.promise.then(() => null);
  };
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const pending = request(address + '/api/repos/pick-directory', { method: 'POST' });
  pending.on('error', () => {});
  pending.end();
  await started.promise;
  pending.destroy();
  await cancelled.promise;
});
