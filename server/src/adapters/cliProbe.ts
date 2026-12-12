import type { WorkerProfile } from '../types.js';
import { asRecord, cliCommand, openCli, type JsonRecord } from './cliSupport.js';
import { CodexRpc } from './codexRpc.js';

export const CLI_PROBE_TIMEOUT_MS = 8_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

async function boundedProbe<T>(child: ReturnType<typeof openCli>, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let expired = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error('CLI 查询超时。'));
    }, CLI_PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    // 超时即终止整个进程树；正常完成让 CLI 先通过标准输入关闭退出。
    void child.stop(expired);
  }
}

export async function withCodexProbe<T>(
  worker: WorkerProfile,
  probe: (call: (method: string, params: JsonRecord) => Promise<JsonRecord>) => Promise<T>,
): Promise<T> {
  const child = openCli({ command: cliCommand(worker), args: ['app-server', '--listen', 'stdio://'] },
    { cwd: process.cwd(), worker }, (frame) => rpc.receive(frame));
  const rpc = new CodexRpc(child.stdin, CLI_PROBE_TIMEOUT_MS);
  void child.closed.then(() => rpc.disconnect());
  async function call(method: string, params: JsonRecord): Promise<JsonRecord> {
    const reply = await rpc.call(method, params);
    if (reply.status !== 'ok') throw new Error(reply.reason);
    const result = asRecord(reply.result);
    if (!result) throw new Error('Codex 返回了无效的查询结果。');
    return result;
  }
  const run = async () => {
    await call('initialize', { clientInfo: { name: 'agent_hub', version: '0.1.0' } });
    if (!rpc.send({ method: 'initialized' })) throw new Error('Codex 初始化失败。');
    return probe(call);
  };
  try {
    return await boundedProbe(child, run());
  } finally {
    rpc.disconnect();
  }
}

export async function readCliCommand(worker: WorkerProfile, args: string[]): Promise<string> {
  const command = cliCommand(worker);
  let bytes = 0;
  const lines: string[] = [];
  const child = openCli({ command, args },
    { cwd: process.cwd(), worker }, () => {}, (line) => {
      if (bytes > MAX_OUTPUT_BYTES) return;
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > MAX_OUTPUT_BYTES) void child.stop(true);
      else lines.push(line);
    });
  child.stdin.end();
  const code = await boundedProbe(child, child.closed);
  if (code !== 0 || bytes > MAX_OUTPUT_BYTES) throw new Error('CLI 查询未成功，请检查版本和登录状态。');
  return lines.join('\n');
}
