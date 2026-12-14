import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { displayManagedPath, resolveRuntimeDir } from '../src/runtimePaths.js';

const installDir = realpathSync.native(fileURLToPath(new URL('../..', import.meta.url)));
const sourceEntry = path.join(installDir, 'server', 'src', 'index.ts');
const recordPath = (dir: string) => path.join(dir, 'instance.json');

interface Instance {
  pid: number;
  processCreationId: string;
  entryPath: string;
  installDir: string;
  dataDir: string;
  port: number;
}

async function until<T>(check: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error('等待超时：' + label);
}

function finished(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null;
}

function fixture(t: TestContext) {
  const parent = realpathSync.native(os.tmpdir());
  const root = mkdtempSync(path.join(parent, 'agent hub 实例测试 '));
  const links = new Map<string, string>();
  const children: ChildProcess[] = [];
  const databases: DatabaseSync[] = [];
  function link(target: string, name: string) {
    assert.ok(path.resolve(name).startsWith(root + path.sep));
    symlinkSync(target, name, process.platform === 'win32' ? 'junction' : 'dir');
    links.set(name, realpathSync.native(target));
  }
  t.after(async () => {
    for (const child of children) {
      if (child.pid && !finished(child)) {
        child.kill('SIGKILL');
        await until(() => finished(child) || undefined, '清理测试子进程');
      }
    }
    for (const db of databases) db.close();
    assert.equal(realpathSync.native(root), root);
    assert.equal(path.dirname(root), parent);
    // 副本的依赖联接指向真实安装。先核实并拆除本用例建立的链接，只递归清理临时现场。
    for (const [name, target] of links) {
      assert.ok(lstatSync(name).isSymbolicLink());
      assert.equal(realpathSync.native(name), target);
      unlinkSync(name);
    }
    // 停止脚本退出后，Windows 可能暂时仍占用安装目录，异步等待句柄释放并将最终清理失败交还测试。
    await rm(root, { recursive: true, maxRetries: 10, retryDelay: 100 });
    assert.ok(!existsSync(root), '临时实例目录未清理');
  });

  function run(args: string[], env: NodeJS.ProcessEnv = process.env) {
    const child = spawn(process.execPath, args, { cwd: installDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.push(child);
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    return { child, output: () => output };
  }
  function start(dir: string, port = 0) {
    return run(['--import', 'tsx', sourceEntry], {
      ...process.env, AGENT_HUB_DATA_DIR: dir, AGENT_HUB_WORKTREES_DIR: path.join(root, '工作树'), PORT: String(port),
    });
  }
  function connect(dir: string) {
    const db = new DatabaseSync(path.join(dir, 'agent-hub.db'));
    databases.push(db);
    return db;
  }
  async function external(port = 0) {
    // 入口故意作为额外参数出现，检验停止脚本是否将普通参数误判为 Node 的主程序。
    const service = run(['-e', `
      const server = require('node:http').createServer((req, res) => res.end('external'));
      server.listen(Number(process.argv[1]), '127.0.0.1', () => console.log(server.address().port));
    `, '--', String(port), sourceEntry]);
    const actualPort = await until(() => {
      assert.ok(!finished(service.child), service.output());
      const match = service.output().match(/^([0-9]+)\s*$/m);
      return match ? Number(match[1]) : undefined;
    }, '外部监听者');
    return { ...service, port: actualPort };
  }
  return { root, start, connect, external, link };
}

type Service = ReturnType<ReturnType<typeof fixture>['start']>;

function readRecord(dir: string): Instance {
  return JSON.parse(readFileSync(recordPath(dir), 'utf8'));
}

async function ready(service: Service, dir: string) {
  const record = await until(() => {
    assert.ok(!finished(service.child), '服务提前退出：' + service.output());
    try {
      const current = readRecord(dir);
      return current.pid === service.child.pid ? current : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }, '发布就绪实例记录');
  assert.equal(record.entryPath, sourceEntry);
  assert.equal(record.installDir, installDir);
  assert.equal(record.dataDir, realpathSync.native(dir));
  assert.ok(record.processCreationId);
  assert.ok(record.port > 0);
  await assertHealthy(record.port);
  return record;
}

async function assertHealthy(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
}

async function crash(service: Service) {
  assert.ok(service.child.kill('SIGKILL'));
  await until(() => finished(service.child) || undefined, '测试实例异常退出');
}

async function assertFailed(service: Service, reason: RegExp) {
  await until(() => finished(service.child) || undefined, '竞争实例退出');
  assert.ok(service.child.exitCode && service.child.exitCode > 0, service.output());
  assert.match(service.output(), reason);
}

function seed(db: DatabaseSync) {
  db.exec(`
    INSERT INTO tasks(id, repo_id, title, requirement, status, created_at, updated_at)
    VALUES ('T-001', 'repo-agent-hub', '执行中任务', '保留现场', 'RUNNING', '原时间', '原时间');
    INSERT INTO subtasks(id, task_id, title, prompt, worker_id, status, created_at, updated_at)
    VALUES ('S-001', 'T-001', '执行中子任务', '现场', 'codex-reviewer', 'RUNNING', '原时间', '原时间');
    INSERT INTO task_messages(task_id, worker_id, mode, role, content, created_at, request_id,
                              turn_id, delivery_mode, delivery_status, delivery_version)
    VALUES ('T-001', 'codex-reviewer', 'diagnose', 'user', '执行中监工咨询', '原时间', '请求', '轮次', 'queue', 'running', 2);
  `);
}

function snapshot(db: DatabaseSync) {
  return {
    tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
    subtasks: db.prepare('SELECT * FROM subtasks ORDER BY id').all(),
    turns: db.prepare('SELECT * FROM task_messages ORDER BY id').all(),
    logs: db.prepare('SELECT * FROM run_logs ORDER BY id').all(),
  };
}

test('从其他目录启动仍按安装位置解析运行目录，嵌套工作树优先显示自身相对路径', (t) => {
  const cwd = process.cwd();
  const env = process.env;
  t.after(() => {
    process.chdir(cwd);
    process.env = env;
  });
  process.chdir(os.tmpdir());
  process.env = { ...env };
  delete process.env.AGENT_HUB_DATA_DIR;
  delete process.env.AGENT_HUB_WORKTREES_DIR;
  for (const name of ['data', 'worktrees'] as const) assert.equal(resolveRuntimeDir(name), path.join(installDir, name));
  const runtime = path.join(installDir, 'runtime');
  process.env.AGENT_HUB_DATA_DIR = 'runtime';
  process.env.AGENT_HUB_WORKTREES_DIR = path.join(runtime, 'trees');
  assert.equal(resolveRuntimeDir('data'), runtime);
  assert.equal(displayManagedPath(path.join(runtime, '附件')), 'data/附件');
  assert.equal(displayManagedPath(path.join(runtime, 'trees', 'T-001', '子任务')), 'worktrees/T-001/子任务');
  const other = path.join(installDir, 'runtime-other', '附件');
  assert.equal(displayManagedPath(other), other);
});

test('锁库存在写事务时不加载会创建业务文件的模块', async (t) => {
  const f = fixture(t);
  const dir = path.join(f.root, '首次启动');
  mkdirSync(dir);
  const lockName = 'instance-lock.sqlite';
  const lock = new DatabaseSync(path.join(dir, lockName));
  try {
    lock.exec('BEGIN IMMEDIATE');
    const before = readdirSync(dir);
    const contender = f.start(dir);
    await assertFailed(contender, /数据目录.*占用/);
    assert.deepEqual(readdirSync(dir), before);
  } finally {
    lock.close();
  }
});

test('同数据目录在相同及不同端口均拒绝竞争，异常退出后只恢复一次', async (t) => {
  const f = fixture(t);
  const dir = path.join(f.root, '现场');
  const owner = f.start(dir);
  const record = await ready(owner, dir);
  const db = f.connect(dir);
  seed(db);
  const before = snapshot(db);
  const alias = path.join(f.root, '目录别名');
  f.link(dir, alias);
  for (const [sameDataDir, port] of [[dir, record.port], [alias, 0]] as const) {
    await assertFailed(f.start(sameDataDir, port), /数据目录.*占用/);
    assert.deepEqual(snapshot(db), before);
    assert.deepEqual(readRecord(dir), record);
    await assertHealthy(record.port);
  }
  await crash(owner);
  const replacement = f.start(dir, record.port);
  await ready(replacement, dir);
  const after = snapshot(db);
  assert.equal(after.tasks[0].status, 'PAUSED_ATTENTION');
  assert.equal(after.subtasks[0].status, 'FAILED');
  assert.deepEqual(after.turns.map((r) => [r.role, r.delivery_status, r.delivery_version]), [
    ['user', 'interrupted', 3], ['assistant', 'interrupted', 3],
  ]);
  assert.equal(after.logs.length, 1);
  await crash(replacement);
  await ready(f.start(dir, record.port), dir);
  assert.deepEqual(snapshot(db), after);
});

test('仅端口冲突及恢复异常时保留任务、子任务、监工轮次并释放启动资源', async (t) => {
  const f = fixture(t);
  const dir = path.join(f.root, '独立现场');
  const original = f.start(dir);
  await ready(original, dir);
  const db = f.connect(dir);
  seed(db);
  await crash(original);
  const before = snapshot(db);
  const listener = await f.external();
  await assertFailed(f.start(dir, listener.port), /EADDRINUSE/);
  assert.deepEqual(snapshot(db), before);
  assert.equal(await (await fetch(`http://127.0.0.1:${listener.port}`)).text(), 'external');
  await crash(listener);

  db.exec(`CREATE TRIGGER reject_recovery BEFORE UPDATE OF status ON tasks
    BEGIN SELECT RAISE(ABORT, '模拟恢复失败'); END`);
  const failed = f.start(dir, listener.port);
  await assertFailed(failed, /模拟恢复失败/);
  assert.deepEqual(snapshot(db), before);
  if (existsSync(recordPath(dir))) assert.notEqual(readRecord(dir).pid, failed.child.pid);
  db.exec('DROP TRIGGER reject_recovery');
  db.exec(`CREATE TRIGGER reject_turn BEFORE INSERT ON task_messages WHEN NEW.role = 'assistant'
    BEGIN SELECT RAISE(ABORT, '模拟监工恢复失败'); END`);
  await assertFailed(f.start(dir, listener.port), /模拟监工恢复失败/);
  assert.deepEqual(snapshot(db), before);
  assert.ok(!existsSync(recordPath(dir)));
  db.exec('DROP TRIGGER reject_turn');

  db.exec('BEGIN IMMEDIATE');
  const restarting = f.start(dir, listener.port);
  try {
    await until(async () => {
      assert.ok(!finished(restarting.child), restarting.output());
      return new Promise<true | undefined>((resolve) => {
        const socket = createConnection(listener.port, '127.0.0.1');
        socket.once('error', () => resolve(undefined));
        socket.once('connect', () => { socket.destroy(); resolve(true); });
      });
    }, '服务占用端口，等待恢复现场');
    assert.ok(!existsSync(recordPath(dir)));
    await assert.rejects(fetch(`http://127.0.0.1:${listener.port}/api/tasks`, { signal: AbortSignal.timeout(300) }));
    assert.deepEqual(snapshot(db), before);
  } finally {
    db.exec('ROLLBACK');
  }
  await ready(restarting, dir);
});

function batch(which: 'start' | 'stop', installation: string, dataDir: string, port: number) {
  const result = spawnSync('cmd.exe', ['/d', '/c', `${which}-agent-hub.bat`, '--no-pause'], {
    cwd: installation, windowsHide: true, encoding: 'utf8', timeout: 90_000,
    env: {
      ...process.env, PORT: String(port), AGENT_HUB_NONINTERACTIVE: '1', AGENT_HUB_DATA_DIR: dataDir,
      AGENT_HUB_WORKTREES_DIR: path.join(path.dirname(dataDir), '工作树'),
    },
  });
  const output = result.stdout + result.stderr;
  if (result.error) throw new Error('调用批处理失败：' + output, { cause: result.error });
  assert.ok(output.trim(), '批处理应说明执行结果');
  return { code: result.status, output };
}

function prepareCopy(installation: string, link: ReturnType<typeof fixture>['link']) {
  const sourceDir = path.join(installDir, 'server', 'src');
  const sourceFiles = readdirSync(sourceDir, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile()).map((item) => path.relative(installDir, path.join(item.parentPath, item.name)));
  for (const name of ['start-agent-hub.bat', 'stop-agent-hub.bat', 'scripts/stop-agent-hub.ps1',
    'server/package.json', 'server/tsconfig.json', ...sourceFiles]) {
    const dest = path.join(installation, name);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(path.join(installDir, name), dest);
  }
  const require = createRequire(import.meta.url);
  const modules = path.dirname(path.dirname(require.resolve('typescript/package.json')));
  link(modules, path.join(installation, 'node_modules'));
  writeFileSync(path.join(installation, 'package.json'), JSON.stringify({
    private: true, scripts: { build: 'tsc -p server/tsconfig.json' },
  }), 'utf8');
}

test('Windows 停止脚本核实进程身份和安装路径，仅终止当前实例', { skip: process.platform !== 'win32' }, async (t) => {
  const f = fixture(t);
  const data = path.join(f.root, '源码数据');
  const source = f.start(data);
  const record = await ready(source, data);
  assert.match(record.processCreationId, /^\d+$/);
  const external = await f.external();
  const empty = path.join(f.root, '外部监听者');
  mkdirSync(empty);
  function rejected(dir: string, port: number, reason: RegExp) {
    const result = batch('stop', installDir, dir, port);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, reason);
  }
  rejected(empty, external.port, /没有实例记录/);
  const time = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-Process -Id ${external.child.pid}).StartTime.ToUniversalTime().ToFileTimeUtc().ToString()`], { encoding: 'utf8' });
  assert.equal(time.status, 0, time.stderr);
  const creationId = time.stdout.trim();
  assert.match(creationId, /^\d+$/);
  writeFileSync(recordPath(empty), JSON.stringify({
    ...record, dataDir: realpathSync.native(empty), pid: external.child.pid, processCreationId: creationId, port: external.port,
  }));
  rejected(empty, external.port, /命令行中未找到可核实的绝对服务入口/);
  assert.equal(await (await fetch(`http://127.0.0.1:${external.port}`)).text(), 'external');

  writeFileSync(recordPath(data), JSON.stringify({ ...record, port: external.port }));
  rejected(data, external.port, /监听 PID 与记录不匹配/);
  await assertHealthy(record.port);

  writeFileSync(recordPath(empty), JSON.stringify(record));
  rejected(empty, record.port, /安装位置或数据目录不匹配/);
  await assertHealthy(record.port);

  writeFileSync(recordPath(data), JSON.stringify({ ...record, processCreationId: String(BigInt(record.processCreationId) - 1n) }));
  rejected(data, record.port, /进程创建标识不匹配/);
  await assertHealthy(record.port);
  writeFileSync(recordPath(data), JSON.stringify(record));

  const copy = path.join(f.root, '另一份 安装');
  const otherData = path.join(f.root, '另一份 数据');
  prepareCopy(copy, f.link);
  try {
    const start = batch('start', copy, otherData, 0);
    assert.equal(start.code, 0, start.output);
    const other = readRecord(otherData);
    assert.equal(other.entryPath, realpathSync.native(path.join(copy, 'server', 'dist', 'index.js')));
    assert.equal(other.installDir, realpathSync.native(copy));
    assert.equal(other.dataDir, realpathSync.native(otherData));
    rejected(otherData, other.port, /安装位置或数据目录不匹配/);
    await assertHealthy(other.port);
    const stopped = batch('stop', installDir, data, record.port);
    assert.equal(stopped.code, 0, stopped.output);
    await until(() => finished(source.child) || undefined, '源码实例被核实并终止');
    await assertHealthy(other.port);
    assert.equal(await (await fetch(`http://127.0.0.1:${external.port}`)).text(), 'external');
  } finally {
    if (existsSync(recordPath(otherData))) {
      const port = readRecord(otherData).port;
      const stopped = batch('stop', copy, otherData, port);
      assert.equal(stopped.code, 0, stopped.output);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) }));
    }
  }
});
