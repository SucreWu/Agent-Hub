import assert from 'node:assert/strict';
import type { ExecFileException, ExecFileOptions } from 'node:child_process';
import { test } from 'node:test';
import {
  INITIAL_DIR_ENV_KEY,
  pickLocalDirectory,
  SYSTEM_DIALOG_TIMEOUT_MS,
  SystemDialogError,
  type ExecFileFn,
  type FsStatFn,
} from '../src/systemDialog.js';

interface RecordedCall {
  file: string;
  args: string[];
  options: ExecFileOptions;
}

type MockExecHandler = (
  call: RecordedCall,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => void;

function createMockExec(handler: MockExecHandler): { exec: ExecFileFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const exec = ((
    file: string,
    args: readonly string[] | undefined,
    options: ExecFileOptions | undefined,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ) => {
    const call: RecordedCall = {
      file,
      args: [...(args ?? [])],
      options: options ?? {},
    };
    calls.push(call);
    handler(call, callback);
    return {} as ReturnType<ExecFileFn>;
  }) as unknown as ExecFileFn;
  return { exec, calls };
}

function makeExecError(
  message: string,
  extra: Partial<ExecFileException & { code: string | number; stderr: string; stdout: string }> = {},
): ExecFileException {
  return Object.assign(new Error(message), extra) as ExecFileException;
}

function createStatStub(entries: Record<string, 'dir' | 'file'>): FsStatFn {
  return async (targetPath: string) => {
    const kind = entries[targetPath];
    if (!kind) {
      const err = Object.assign(new Error(`ENOENT: ${targetPath}`), { code: 'ENOENT' });
      throw err;
    }
    return { isDirectory: () => kind === 'dir' };
  };
}

test('win32 构造 PowerShell 参数、通过环境变量传递 initialPath 防注入并解析 UTF-8 结果', async () => {
  const injectionDir = "D:\\repos\\demo'; Start-Process calc.exe; #";
  const selectedDir = 'D:\\工作区\\中文项目';
  const { exec, calls } = createMockExec((_call, cb) => {
    cb(null, `\uFEFF${selectedDir}\r\n`, '');
  });

  const result = await pickLocalDirectory({
    platform: 'win32',
    initialPath: injectionDir,
    exec,
    fsStat: createStatStub({ [injectionDir]: 'dir' }),
  });

  assert.equal(result, selectedDir);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.file, 'powershell.exe');
  assert.deepEqual(call.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-STA', '-Command']);
  const script = call.args[4];
  assert.match(script, /\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8/);
  assert.match(script, /IFileOpenDialog/);
  assert.match(script, /FolderBrowserDialog/);
  assert.match(script, /AGENT_HUB_PICK_INITIAL_DIR/);
  assert.equal(script.includes('Start-Process calc.exe'), false);
  assert.equal(script.includes(injectionDir), false);
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.timeout, SYSTEM_DIALOG_TIMEOUT_MS);
  assert.equal(call.options.env?.[INITIAL_DIR_ENV_KEY], injectionDir);
});

test('win32 当 initialPath 指向文件时取父目录，不存在时忽略不报错，取消返回 null', async () => {
  const filePath = 'D:\\repos\\project\\README.md';
  const parentDir = 'D:\\repos\\project';
  const { exec, calls } = createMockExec((_call, cb) => {
    cb(null, '', '');
  });

  const cancelledFromFile = await pickLocalDirectory({
    platform: 'win32',
    initialPath: filePath,
    exec,
    fsStat: createStatStub({ [filePath]: 'file', [parentDir]: 'dir' }),
  });
  assert.equal(cancelledFromFile, null);
  assert.equal(calls[0].options.env?.[INITIAL_DIR_ENV_KEY], parentDir);

  const missingResult = await pickLocalDirectory({
    platform: 'win32',
    initialPath: 'D:\\repos\\does-not-exist',
    exec,
    fsStat: createStatStub({}),
  });
  assert.equal(missingResult, null);
  assert.equal(calls[1].options.env?.[INITIAL_DIR_ENV_KEY], undefined);
});

test('darwin 调用 osascript 通过环境变量传递初始路径，正常返回去尾斜杠且取消返回 null', async () => {
  const initialDir = '/Users/dev/work"; do shell script "id';
  const { exec, calls } = createMockExec((_call, cb) => {
    cb(null, '/Users/dev/selected-repo/\n', '');
  });

  const selected = await pickLocalDirectory({
    platform: 'darwin',
    initialPath: initialDir,
    exec,
    fsStat: createStatStub({ [initialDir]: 'dir' }),
  });

  assert.equal(selected, '/Users/dev/selected-repo');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'osascript');
  assert.equal(calls[0].args[0], '-e');
  assert.match(calls[0].args[1], /choose folder/);
  assert.equal(calls[0].args[1].includes('do shell script'), false);
  assert.equal(calls[0].options.env?.[INITIAL_DIR_ENV_KEY], initialDir);

  const cancelCases = [
    'execution error: User canceled. (-128)',
    'osascript: User canceled',
  ];
  for (const stderr of cancelCases) {
    const cancelMock = createMockExec((_call, cb) => {
      cb(makeExecError('Command failed', { code: 1, stderr }), '', stderr);
    });
    const cancelled = await pickLocalDirectory({
      platform: 'darwin',
      exec: cancelMock.exec,
      fsStat: createStatStub({}),
    });
    assert.equal(cancelled, null);
  }
});

test('linux 优先调用 zenity，缺失时降级 kdialog，支持取消返回 null 与全部缺失 501', async () => {
  const initialDir = '/home/dev/workspace';
  const statStub = createStatStub({ [initialDir]: 'dir' });

  const zenityMock = createMockExec((_call, cb) => {
    cb(null, '/home/dev/workspace/app\n', '');
  });
  const zenityResult = await pickLocalDirectory({
    platform: 'linux',
    initialPath: initialDir,
    exec: zenityMock.exec,
    fsStat: statStub,
  });
  assert.equal(zenityResult, '/home/dev/workspace/app');
  assert.equal(zenityMock.calls.length, 1);
  assert.equal(zenityMock.calls[0].file, 'zenity');
  assert.ok(zenityMock.calls[0].args.includes('--file-selection'));
  assert.ok(zenityMock.calls[0].args.includes('--directory'));
  assert.ok(zenityMock.calls[0].args.includes(`--filename=${initialDir}/`));

  const kdialogFallback = createMockExec((call, cb) => {
    if (call.file === 'zenity') {
      cb(makeExecError('spawn zenity ENOENT', { code: 'ENOENT' }), '', '');
      return;
    }
    cb(null, '/home/dev/kdialog-picked\n', '');
  });
  const kdialogResult = await pickLocalDirectory({
    platform: 'linux',
    initialPath: initialDir,
    exec: kdialogFallback.exec,
    fsStat: statStub,
  });
  assert.equal(kdialogResult, '/home/dev/kdialog-picked');
  assert.deepEqual(kdialogFallback.calls.map((c) => c.file), ['zenity', 'kdialog']);
  assert.equal(kdialogFallback.calls[1].args[0], '--getexistingdirectory');
  assert.equal(kdialogFallback.calls[1].args[1], initialDir);

  const cancelMock = createMockExec((_call, cb) => {
    cb(makeExecError('Command failed', { code: 1 }), '', 'Gtk-Message: ignored warning');
  });
  const cancelled = await pickLocalDirectory({
    platform: 'linux',
    exec: cancelMock.exec,
    fsStat: createStatStub({}),
  });
  assert.equal(cancelled, null);

  const missingBothMock = createMockExec((call, cb) => {
    cb(makeExecError(`spawn ${call.file} ENOENT`, { code: 'ENOENT' }), '', '');
  });
  await assert.rejects(
    () => pickLocalDirectory({ platform: 'linux', exec: missingBothMock.exec, fsStat: createStatStub({}) }),
    (error: unknown) => {
      assert.ok(error instanceof SystemDialogError);
      assert.equal(error.statusCode, 501);
      assert.equal(error.message, '当前 Linux 环境未安装 zenity 或 kdialog，请直接粘贴本地目录路径');
      return true;
    },
  );
  assert.deepEqual(missingBothMock.calls.map((c) => c.file), ['zenity', 'kdialog']);
});

test('不支持平台抛出 501 SystemDialogError', async () => {
  await assert.rejects(
    () => pickLocalDirectory({ platform: 'freebsd', fsStat: createStatStub({}) }),
    (error: unknown) => {
      assert.ok(error instanceof SystemDialogError);
      assert.equal(error.statusCode, 501);
      return true;
    },
  );
});

test('并发调用抛出 409 SystemDialogError，结束后正确释放并发锁', async () => {
  let releaseFirst: (() => void) | null = null;
  const { exec } = createMockExec((_call, cb) => {
    releaseFirst = () => cb(null, 'D:\\repos\\first\r\n', '');
  });

  const firstPromise = pickLocalDirectory({
    platform: 'win32',
    exec,
    fsStat: createStatStub({}),
  });

  await assert.rejects(
    () => pickLocalDirectory({ platform: 'win32', exec, fsStat: createStatStub({}) }),
    (error: unknown) => {
      assert.ok(error instanceof SystemDialogError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.message, '已有系统目录选择窗口打开，请先完成选择或取消');
      return true;
    },
  );

  // 等待 resolveInitialDirectory 微任务完成，确保已进入 exec 回调等待状态
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(releaseFirst);
  releaseFirst();
  assert.equal(await firstPromise, 'D:\\repos\\first');

  const secondMock = createMockExec((_call, cb) => {
    cb(null, 'D:\\repos\\second\r\n', '');
  });
  assert.equal(
    await pickLocalDirectory({ platform: 'win32', exec: secondMock.exec, fsStat: createStatStub({}) }),
    'D:\\repos\\second',
  );
});

test('超时异常抛出 504 SystemDialogError 并释放并发锁', async () => {
  const timeoutMock = createMockExec((_call, cb) => {
    cb(makeExecError('Command timed out', { killed: true, signal: 'SIGTERM' }), '', '');
  });

  await assert.rejects(
    () => pickLocalDirectory({ platform: 'win32', exec: timeoutMock.exec, fsStat: createStatStub({}) }),
    (error: unknown) => {
      assert.ok(error instanceof SystemDialogError);
      assert.equal(error.statusCode, 504);
      assert.match(error.message, /超时/);
      return true;
    },
  );

  const recoveryMock = createMockExec((_call, cb) => {
    cb(null, 'D:\\repos\\after-timeout\r\n', '');
  });
  assert.equal(
    await pickLocalDirectory({ platform: 'win32', exec: recoveryMock.exec, fsStat: createStatStub({}) }),
    'D:\\repos\\after-timeout',
  );
});

test('取消原页面的选择请求后立即重开，等原窗口退出并选中新目录', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const pending = createMockExec((call, callback) => {
    assert.equal(call.options.signal, controller.signal);
    call.options.signal?.addEventListener('abort', () => setImmediate(() => {
      callback(makeExecError('请求已取消', { code: 'ABORT_ERR' }), '', '');
    }), { once: true });
    started.resolve();
  });
  const first = pickLocalDirectory({ platform: 'win32', exec: pending.exec, signal: controller.signal });
  await started.promise;
  controller.abort();

  const next = createMockExec((_call, callback) => callback(null, 'D:\\repos\\下一次选择', ''));
  assert.equal(await pickLocalDirectory({ platform: 'win32', exec: next.exec }), 'D:\\repos\\下一次选择');
  assert.equal(await first, null);
});
