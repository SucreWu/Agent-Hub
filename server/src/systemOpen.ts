import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { AttachmentError } from './attachments.js';

export const BLOCKED_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.msp', '.scr', '.pif',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.ps1', '.psm1',
  '.hta', '.cpl', '.reg', '.lnk', '.app', '.command', '.sh',
]);
const OPEN_TIMEOUT = 10_000;
const execFileAsync = promisify(execFile);

function openExtension(filename: string): string {
  const name = path.basename(filename).replace(/[.\s]+$/, '').toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot);
}

export function assertSafeToOpen(filePath: string, filename?: string): void {
  if (BLOCKED_OPEN_EXTENSIONS.has(openExtension(filePath)) ||
      (filename !== undefined && BLOCKED_OPEN_EXTENSIONS.has(openExtension(filename)))) {
    throw new AttachmentError('出于安全原因，不支持通过系统直接打开可执行或脚本文件', 400);
  }
}

export async function openFileInSystem(filePath: string, filename?: string): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const file = await stat(resolvedPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new AttachmentError('找不到附件文件', 404);
    }
    throw new AttachmentError('无法访问附件文件，请检查文件权限', 500);
  });
  assertSafeToOpen(resolvedPath, filename);
  if (!file.isFile()) throw new AttachmentError('找不到附件文件', 404);

  try {
    if (process.platform === 'win32') {
      await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:AGENT_HUB_OPEN_PATH',
      ], {
        env: { ...process.env, AGENT_HUB_OPEN_PATH: resolvedPath },
        windowsHide: true,
        timeout: OPEN_TIMEOUT,
      });
    } else {
      const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
      await execFileAsync(command, [resolvedPath], { timeout: OPEN_TIMEOUT });
    }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean };
    const message = failure.killed
      ? '系统打开附件超时'
      : '系统打开附件失败，请检查是否已配置默认打开程序';
    throw new AttachmentError(message, 500);
  }
}
