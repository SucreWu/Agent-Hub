import { asRecord, type JsonRecord, type openCli } from './cliSupport.js';

type RpcReply =
  | { status: 'ok'; result: unknown }
  | { status: 'rejected' | 'unknown'; reason: string };

export class CodexRpc {
  private nextId = 0;
  private disconnected = false;
  private readonly pending = new Map<number, (reply: RpcReply) => void>();

  constructor(private readonly stdin: ReturnType<typeof openCli>['stdin'], private readonly timeoutMs: number) {
    stdin.on('error', () => this.disconnect());
  }

  private get writable() {
    return !this.disconnected && this.stdin.writable;
  }

  call(method: string, params: JsonRecord): Promise<RpcReply> {
    if (!this.writable) {
      return Promise.resolve({ status: 'rejected', reason: 'Codex 输入流已关闭。' });
    }
    const id = ++this.nextId;
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        settle({ status: 'unknown', reason: '等待 Codex 回执超时。' });
      }, this.timeoutMs);
      const settle = (reply: RpcReply) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        resolve(reply);
      };
      this.pending.set(id, settle);
      this.send({ id, method, params });
    });
  }

  send(frame: JsonRecord): boolean {
    if (!this.writable) return false;
    try {
      this.stdin.write(JSON.stringify(frame) + '\n', 'utf8', (err) => {
        if (err) this.disconnect();
      });
      return true;
    } catch {
      this.disconnect();
      return false;
    }
  }

  receive(frame: JsonRecord): boolean {
    if (typeof frame.method === 'string' || typeof frame.id !== 'number') return false;
    const settle = this.pending.get(frame.id);
    const error = asRecord(frame.error);
    if (typeof error?.code === 'number' && typeof error.message === 'string' && !Object.hasOwn(frame, 'result')) {
      settle?.({ status: 'rejected', reason: 'Codex 拒绝了本次请求。' });
    } else if (!Object.hasOwn(frame, 'error') && Object.hasOwn(frame, 'result')) {
      settle?.({ status: 'ok', result: frame.result });
    } else {
      settle?.({ status: 'unknown', reason: 'Codex 回执格式无效。' });
    }
    return true;
  }

  disconnect() {
    this.disconnected = true;
    for (const settle of this.pending.values()) {
      settle({ status: 'unknown', reason: '收到 Codex 回执前连接已中断。' });
    }
  }
}
