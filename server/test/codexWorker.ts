import type { WorkerProfile } from '../src/types.js';

export function codexTestWorker(id = 'codex-main', permission: WorkerProfile['permission'] = 'workspace-write'): WorkerProfile {
  return {
    id, name: '测试工人', engine: 'codex', commandPath: process.execPath,
    model: '', reasoningEffort: '', permission, maxConcurrency: 1,
    extraArgs: [], envVars: {}, systemPrompt: '', status: 'AVAILABLE', lastError: null, createdAt: '',
  };
}
