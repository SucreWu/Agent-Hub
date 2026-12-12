import { execFile, type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';

export const SYSTEM_DIALOG_TIMEOUT_MS = 120_000;
export const INITIAL_DIR_ENV_KEY = 'AGENT_HUB_PICK_INITIAL_DIR';

const DIALOG_TITLE = '选择本地项目目录';
const CONCURRENT_DIALOG_ERROR = '已有系统目录选择窗口打开，请先完成选择或取消';
const LINUX_TOOL_MISSING_ERROR = '当前 Linux 环境未安装 zenity 或 kdialog，请直接粘贴本地目录路径';
const TIMEOUT_ERROR = '系统目录选择超时，请重试或直接粘贴本地目录路径';
const GENERIC_FAILURE_ERROR = '唤起系统目录选择器失败，请直接粘贴本地目录路径';

const MAC_CANCEL_PATTERN = /user cancel(?:ed|led)|-128/i;
const LINUX_DISPLAY_ERROR_PATTERN = /cannot open display|failed to open display|no protocol specified|unable to init server/i;

export class SystemDialogError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = 'SystemDialogError';
  }
}

export type ExecFileFn = typeof execFile;
export type FsStatFn = (targetPath: string) => Promise<{ isDirectory(): boolean }>;

export interface PickLocalDirectoryOptions {
  initialPath?: string;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  exec?: ExecFileFn;
  fsStat?: FsStatFn;
  timeoutMs?: number;
}

interface ExecResult {
  stdout: string;
  stderr: string;
}

type ExecFailure = ExecFileException & {
  stdout?: string | Buffer;
  stderr?: string | Buffer;
};

const WINDOWS_PICKER_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Windows.Forms, System.Drawing',
  '$initialDir = $env:AGENT_HUB_PICK_INITIAL_DIR',
  '$owner = New-Object System.Windows.Forms.Form',
  '$owner.TopMost = $true',
  '$owner.ShowInTaskbar = $false',
  '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
  '$workArea = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea',
  '$owner.Location = New-Object System.Drawing.Point(($workArea.X + [int]($workArea.Width / 2)), ($workArea.Y + [int]($workArea.Height / 2)))',
  '$owner.Size = New-Object System.Drawing.Size(1, 1)',
  '$owner.Opacity = 0',
  '$owner.Show()',
  '$owner.Activate()',
  '$cs = @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'namespace AgentHub {',
  '  public static class NativeFolderPicker {',
  '    private const uint FosPickFolders = 0x00000020;',
  '    private const uint FosForceFileSystem = 0x00000040;',
  '    private const uint FosPathMustExist = 0x00000800;',
  '    private const uint SigdnFileSysPath = 0x80058000;',
  '    private const int ErrorCancelled = unchecked((int)0x800704C7);',
  '    private const uint ShowWithoutMoving = 0x0043;',
  '    private static readonly Guid ClsidFileOpenDialog = new Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7");',
  '    private static readonly Guid IidShellItem = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");',
  '    [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '    private interface IFileOpenDialog {',
  '      [PreserveSig] int Show(IntPtr hwndOwner);',
  '      void SetFileTypes(uint count, IntPtr specs);',
  '      void SetFileTypeIndex(uint index);',
  '      void GetFileTypeIndex(out uint index);',
  '      void Advise(IntPtr events, out uint cookie);',
  '      void Unadvise(uint cookie);',
  '      void SetOptions(uint flags);',
  '      void GetOptions(out uint flags);',
  '      void SetDefaultFolder(IShellItem folder);',
  '      void SetFolder(IShellItem folder);',
  '      void GetFolder(out IShellItem folder);',
  '      void GetCurrentSelection(out IShellItem item);',
  '      void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);',
  '      void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);',
  '      void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);',
  '      void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);',
  '      void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);',
  '      void GetResult(out IShellItem item);',
  '    }',
  '    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '    private interface IShellItem {',
  '      void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);',
  '      void GetParent(out IShellItem parent);',
  '      void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string name);',
  '      void GetAttributes(uint mask, out uint attributes);',
  '      void Compare(IShellItem other, uint hint, out int order);',
  '    }',
  '    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]',
  '    private static extern int SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, out IShellItem item);',
  '    private delegate void TimerCallback(IntPtr owner, uint message, UIntPtr id, uint time);',
  '    private static readonly TimerCallback RaisePopup = BringPopupToFront;',
  '    [DllImport("user32.dll")] private static extern UIntPtr SetTimer(IntPtr owner, UIntPtr id, uint interval, TimerCallback callback);',
  '    [DllImport("user32.dll")] private static extern bool KillTimer(IntPtr owner, UIntPtr id);',
  '    [DllImport("user32.dll")] private static extern IntPtr GetLastActivePopup(IntPtr owner);',
  '    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);',
  '    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int cx, int cy, uint flags);',
  '    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);',
  '    public static UIntPtr WatchPopup(IntPtr owner) { return SetTimer(owner, new UIntPtr(1u), 80, RaisePopup); }',
  '    public static void StopWatching(IntPtr owner, UIntPtr id) { if (id != UIntPtr.Zero) KillTimer(owner, id); }',
  '    private static void BringPopupToFront(IntPtr owner, uint message, UIntPtr id, uint time) {',
  '      var popup = GetLastActivePopup(owner);',
  '      if (popup == owner || popup == IntPtr.Zero || !IsWindowVisible(popup)) return;',
  '      if (!SetWindowPos(popup, new IntPtr(-1), 0, 0, 0, 0, ShowWithoutMoving)) return;',
  '      SetForegroundWindow(popup);',
  '      StopWatching(owner, id);',
  '    }',
  '    public static string Pick(IntPtr ownerHandle, string initialDir, string title) {',
  '      var dialogType = Type.GetTypeFromCLSID(ClsidFileOpenDialog);',
  '      var dialog = (IFileOpenDialog)Activator.CreateInstance(dialogType);',
  '      try {',
  '        uint opts;',
  '        dialog.GetOptions(out opts);',
  '        dialog.SetOptions(opts | FosPickFolders | FosForceFileSystem | FosPathMustExist);',
  '        if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);',
  '        if (!string.IsNullOrEmpty(initialDir)) {',
  '          Guid iid = IidShellItem;',
  '          IShellItem folder;',
  '          if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out folder) == 0 && folder != null) {',
  '            try { dialog.SetFolder(folder); } finally { Marshal.ReleaseComObject(folder); }',
  '          }',
  '        }',
  '        int hr = dialog.Show(ownerHandle);',
  '        if (hr == ErrorCancelled) return null;',
  '        if (hr != 0) Marshal.ThrowExceptionForHR(hr);',
  '        IShellItem result;',
  '        dialog.GetResult(out result);',
  '        try {',
  '          string selected;',
  '          result.GetDisplayName(SigdnFileSysPath, out selected);',
  '          return selected;',
  '        } finally {',
  '          if (result != null) Marshal.ReleaseComObject(result);',
  '        }',
  '      } finally {',
  '        Marshal.ReleaseComObject(dialog);',
  '      }',
  '    }',
  '  }',
  '}',
  '"@',
  'try {',
  '  $selected = $null',
  '  $handled = $false',
  '  $pickerType = $null',
  '  $popupTimer = [UIntPtr]::Zero',
  '  try {',
  '    if (-not ("AgentHub.NativeFolderPicker" -as [type])) {',
  '      Add-Type -TypeDefinition $cs -ErrorAction Stop',
  '    }',
  '    $pickerType = "AgentHub.NativeFolderPicker" -as [type]',
  '    $popupTimer = $pickerType::WatchPopup($owner.Handle)',
  `    $selected = [AgentHub.NativeFolderPicker]::Pick($owner.Handle, $initialDir, '${DIALOG_TITLE}')`,
  '    $handled = $true',
  '  } catch {',
  '    $handled = $false',
  '  }',
  '  if (-not $handled) {',
  '    if ($pickerType) { $popupTimer = $pickerType::WatchPopup($owner.Handle) }',
  '    $fallback = New-Object System.Windows.Forms.FolderBrowserDialog',
  '    try {',
  `      $fallback.Description = '${DIALOG_TITLE}'`,
  '      $fallback.ShowNewFolderButton = $true',
  '      if ($initialDir -and (Test-Path -LiteralPath $initialDir -PathType Container)) {',
  '        $fallback.SelectedPath = $initialDir',
  '      }',
  '      if ($fallback.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
  '        $selected = $fallback.SelectedPath',
  '      }',
  '    } finally {',
  '      $fallback.Dispose()',
  '    }',
  '  }',
  '  if ($selected) {',
  '    [Console]::WriteLine($selected)',
  '  }',
  '} finally {',
  '  if ($pickerType) { $pickerType::StopWatching($owner.Handle, $popupTimer) }',
  '  $owner.Close()',
  '  $owner.Dispose()',
  '}',
].join('\n');

const DARWIN_PICKER_SCRIPT = [
  `set initDir to system attribute "${INITIAL_DIR_ENV_KEY}"`,
  'if initDir is not "" then',
  `  return POSIX path of (choose folder with prompt "${DIALOG_TITLE}" default location (POSIX file initDir))`,
  'else',
  `  return POSIX path of (choose folder with prompt "${DIALOG_TITLE}")`,
  'end if',
].join('\n');

let activeDialog: { signal?: AbortSignal; result: Promise<string | null> } | undefined;

function runExecFile(
  execFn: ExecFileFn,
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFn(file, args, options, (error, stdout, stderr) => {
      if (error) {
        const failure = error as ExecFailure;
        if (failure.stdout === undefined && stdout !== undefined) failure.stdout = stdout;
        if (failure.stderr === undefined && stderr !== undefined) failure.stderr = stderr;
        reject(failure);
        return;
      }
      resolve({
        stdout: stdout ? String(stdout) : '',
        stderr: stderr ? String(stderr) : '',
      });
    });
  });
}

function buildChildEnv(initialDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (initialDir) {
    env[INITIAL_DIR_ENV_KEY] = initialDir;
  } else {
    delete env[INITIAL_DIR_ENV_KEY];
  }
  return env;
}

async function resolveInitialDirectory(
  initialPath: string | undefined,
  platform: NodeJS.Platform,
  fsStat: FsStatFn,
): Promise<string | undefined> {
  if (!initialPath) return undefined;
  const trimmed = initialPath.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const candidate = platform === process.platform
    ? path.resolve(trimmed)
    : (pathApi.isAbsolute(trimmed) ? pathApi.normalize(trimmed) : trimmed);

  try {
    const info = await fsStat(candidate);
    if (info.isDirectory()) return candidate;
    const parent = pathApi.dirname(candidate);
    if (!parent || parent === candidate) return undefined;
    const parentInfo = await fsStat(parent);
    return parentInfo.isDirectory() ? parent : undefined;
  } catch {
    return undefined;
  }
}

function parseSelectedPath(stdout: string, platform: NodeJS.Platform): string | null {
  const cleaned = stdout.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return null;
  if (platform !== 'win32' && cleaned.length > 1) {
    return cleaned.replace(/\/+$/, '') || '/';
  }
  return cleaned;
}

function isTimeoutFailure(failure: ExecFailure): boolean {
  return Boolean(failure.killed || failure.code === 'ETIMEDOUT');
}

function readStderrText(failure: ExecFailure): string {
  const stderr = failure.stderr !== undefined ? String(failure.stderr) : '';
  return stderr || failure.message || '';
}

async function pickOnWindows(
  execFn: ExecFileFn,
  initialDir: string | undefined,
  timeout: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const { stdout } = await runExecFile(
      execFn,
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_PICKER_SCRIPT],
      {
        encoding: 'utf8',
        env: buildChildEnv(initialDir),
        windowsHide: true,
        timeout,
        signal,
      },
    );
    return parseSelectedPath(stdout, 'win32');
  } catch (error) {
    const failure = error as ExecFailure;
    if (isTimeoutFailure(failure)) throw new SystemDialogError(TIMEOUT_ERROR, 504);
    throw new SystemDialogError(GENERIC_FAILURE_ERROR, 500);
  }
}

async function pickOnDarwin(
  execFn: ExecFileFn,
  initialDir: string | undefined,
  timeout: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const { stdout } = await runExecFile(
      execFn,
      'osascript',
      ['-e', DARWIN_PICKER_SCRIPT],
      {
        encoding: 'utf8',
        env: buildChildEnv(initialDir),
        timeout,
        signal,
      },
    );
    return parseSelectedPath(stdout, 'darwin');
  } catch (error) {
    const failure = error as ExecFailure;
    if (isTimeoutFailure(failure)) throw new SystemDialogError(TIMEOUT_ERROR, 504);
    if (MAC_CANCEL_PATTERN.test(readStderrText(failure))) return null;
    throw new SystemDialogError(GENERIC_FAILURE_ERROR, 500);
  }
}

async function pickOnLinux(
  execFn: ExecFileFn,
  initialDir: string | undefined,
  timeout: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const env = buildChildEnv(initialDir);
  const zenityArgs = ['--file-selection', '--directory', `--title=${DIALOG_TITLE}`];
  if (initialDir) {
    zenityArgs.push(`--filename=${initialDir.endsWith('/') ? initialDir : `${initialDir}/`}`);
  }
  const kdialogArgs = ['--getexistingdirectory', ...(initialDir ? [initialDir] : []), '--title', DIALOG_TITLE];

  const candidates: Array<{ command: string; args: string[] }> = [
    { command: 'zenity', args: zenityArgs },
    { command: 'kdialog', args: kdialogArgs },
  ];

  let missingCount = 0;
  for (const { command, args } of candidates) {
    try {
      const { stdout } = await runExecFile(execFn, command, args, {
        encoding: 'utf8',
        env,
        timeout,
        signal,
      });
      return parseSelectedPath(stdout, 'linux');
    } catch (error) {
      const failure = error as ExecFailure;
      if (failure.code === 'ENOENT') {
        missingCount += 1;
        continue;
      }
      if (isTimeoutFailure(failure)) throw new SystemDialogError(TIMEOUT_ERROR, 504);
      const numericCode = typeof failure.code === 'number' ? failure.code : Number(failure.code);
      if (numericCode === 1 && !LINUX_DISPLAY_ERROR_PATTERN.test(readStderrText(failure))) {
        return null;
      }
      throw new SystemDialogError(GENERIC_FAILURE_ERROR, 500);
    }
  }

  if (missingCount === candidates.length) {
    throw new SystemDialogError(LINUX_TOOL_MISSING_ERROR, 501);
  }
  throw new SystemDialogError(GENERIC_FAILURE_ERROR, 500);
}

export async function pickLocalDirectory(options: PickLocalDirectoryOptions = {}): Promise<string | null> {
  // 上一个页面已关闭时，先等原窗口退出，再接受新请求。
  if (activeDialog?.signal?.aborted) await activeDialog.result.catch(() => {});
  if (activeDialog) {
    throw new SystemDialogError(CONCURRENT_DIALOG_ERROR, 409);
  }
  const { signal } = options;
  if (signal?.aborted) return null;
  const result = openDirectoryDialog(options);
  activeDialog = { signal, result };
  try {
    return await result;
  } catch (error) {
    if (signal?.aborted) return null;
    throw error;
  } finally {
    activeDialog = undefined;
  }
}

async function openDirectoryDialog(options: PickLocalDirectoryOptions): Promise<string | null> {
  const { signal } = options;
  const platform = options.platform ?? process.platform;
  const execFn = options.exec ?? execFile;
  const fsStat = options.fsStat ?? stat;
  const timeout = options.timeoutMs ?? SYSTEM_DIALOG_TIMEOUT_MS;

  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    throw new SystemDialogError(`当前平台 (${platform}) 暂不支持唤起系统目录选择器`, 501);
  }

  const initialDir = await resolveInitialDirectory(options.initialPath, platform, fsStat);
  if (signal?.aborted) return null;
  if (platform === 'win32') return pickOnWindows(execFn, initialDir, timeout, signal);
  if (platform === 'darwin') return pickOnDarwin(execFn, initialDir, timeout, signal);
  return pickOnLinux(execFn, initialDir, timeout, signal);
}
