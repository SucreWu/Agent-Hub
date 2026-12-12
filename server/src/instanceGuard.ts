import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { HUB_ROOT, resolveRuntimeDir } from './runtimePaths.js';

const runCommand = promisify(execFile);

export interface InstanceGuard {
  prepareRecord(port: number): Promise<() => void>;
  release(): void;
}

async function readProcessCreationId(): Promise<string> {
  if (process.platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = `[Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToUniversalTime().ToFileTimeUtc().ToString()`;
    const { stdout } = await runCommand(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    const fileTime = stdout.trim();
    if (!/^[1-9]\d*$/.test(fileTime)) throw new Error('无法核实当前进程的 Windows 创建时间');
    return fileTime;
  }
  if (process.platform === 'linux') {
    // stat 的第 2 个字段由括号包围，进程名称本身也可能包含空格和括号。
    const [stat, bootId] = await Promise.all([
      fs.promises.readFile('/proc/self/stat', 'utf8'),
      fs.promises.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    ]);
    const startTicks = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
    if (!/^\d+$/.test(startTicks)) throw new Error('无法核实当前进程的启动时刻');
    return `${bootId.trim()}:${startTicks}`;
  }
  const { stdout } = await runCommand('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
  });
  const startTime = stdout.trim();
  if (!startTime) throw new Error('无法核实当前进程的创建时间');
  return startTime;
}

export function acquireInstanceGuard(): InstanceGuard {
  const installDir = fs.realpathSync.native(HUB_ROOT);
  const entryPath = fs.realpathSync.native(process.argv[1]);
  const configuredDir = process.env.AGENT_HUB_DATA_DIR;
  const requestedDir = resolveRuntimeDir('data');
  fs.mkdirSync(requestedDir, { recursive: true });
  const dataDir = fs.realpathSync.native(requestedDir);
  if (configuredDir) process.env.AGENT_HUB_DATA_DIR = dataDir;

  // 锁库不承载业务数据，写事务从启动前一直持有到释放连接。
  const lock = new DatabaseSync(path.join(dataDir, 'instance-lock.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
  } catch (error) {
    lock.close();
    const code = (error as { errcode?: number }).errcode;
    if (code === 5 || code === 6) {
      throw new Error('数据目录已被其他实例占用', { cause: error });
    }
    throw error;
  }

  const recordPath = path.join(dataDir, 'instance.json');
  const stagingPath = path.join(dataDir, 'instance.json.tmp');
  try {
    // 已持有锁，旧实例即使异常终止也不会再发布记录。
    fs.rmSync(recordPath, { force: true });
    fs.rmSync(stagingPath, { force: true });
  } catch (error) {
    lock.close();
    throw error;
  }

  let released = false;
  function release(): void {
    if (released) return;
    released = true;
    process.off('exit', release);
    try {
      fs.rmSync(recordPath, { force: true });
      fs.rmSync(stagingPath, { force: true });
    } finally {
      // 关闭连接会回滚 BEGIN IMMEDIATE，之后的实例才能取得写锁。
      lock.close();
    }
  }
  process.once('exit', release);
  return {
    async prepareRecord(port) {
      const processCreationId = await readProcessCreationId();
      // 并行加载应用可能先失败。核对持锁状态并同步落盘，保证释放后不再碰临时文件。
      if (released) throw new Error('实例锁已释放，无法准备就绪记录');
      const record = { pid: process.pid, processCreationId, entryPath, installDir, dataDir, port };
      fs.writeFileSync(stagingPath, JSON.stringify(record) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return () => {
        if (released) throw new Error('实例锁已释放，无法发布就绪记录');
        fs.renameSync(stagingPath, recordPath);
      };
    },
    release,
  };
}
