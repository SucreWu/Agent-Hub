import assert from 'node:assert/strict';
import { codexTestWorker } from './codexWorker.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { CliUsageResponse } from '../src/types.js';

const dir = mkdtempSync(path.join(tmpdir(), 'hub-model-api-'));
const previousData = process.env.AGENT_HUB_DATA_DIR;
process.env.AGENT_HUB_DATA_DIR = dir;
const { db, store } = await import('../src/db.js');
const traceFile = path.join(dir, 'trace.jsonl');
let service: ChildProcess;
let origin: string;
let repoId: string;
let output = '';

const fake = `
const fs = require('node:fs');
const path = require('node:path');
const trace = (method, params = {}) => fs.appendFileSync(process.env.HUB_TEST_TRACE, JSON.stringify({method, ...params}) + '\\n');
const send = frame => console.log(JSON.stringify(frame));
const args = process.argv.slice(2);
if (args[0] === 'models') { trace('models'); console.log('gemini-test'); }
if (args[0] === 'usage') {
  trace('usage');
  send({command:{data:{groups:[{name:'Gemini',buckets:[{name:'Weekly',remaining_fraction:0.62}]}]}}});
}
if (args[0] === 'app-server') {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    trace(method, {model:params?.model, effort:params?.effort});
    const reply = result => send({id,result});
    if (method === 'initialize') reply({});
    if (method === 'model/list') reply({data:[{id:'rpc-model',displayName:'模型目录测试',isDefault:true}]});
    if (method === 'account/rateLimits/read') reply({rateLimits:{primary:{usedPercent:17,windowDurationMins:300}}});
    if (method === 'thread/start' || method === 'thread/resume') reply({thread:{id:'session'}});
    if (method === 'turn/start') {
      reply({turn:{id:'turn'}});
      send({method:'thread/tokenUsage/updated',params:{threadId:'session',turnId:'turn',tokenUsage:{
        last:{inputTokens:9,cachedInputTokens:2,outputTokens:3},total:{inputTokens:90,outputTokens:30}}}});
      send({method:'turn/completed',params:{threadId:'session',turn:{id:'turn',status:'completed',
        items:[{type:'agentMessage',id:'answer',text:'本轮答复',phase:'final_answer'}]}}});
    }
  });
}
if (args[0] === 'exec') {
  fs.readFileSync(0);
  trace('exec', {model:args[args.indexOf('-m')+1], effort:args.find(arg=>arg.startsWith('model_reasoning_effort='))});
  const fence = String.fromCharCode(96).repeat(3);
  const proposal = '实施方案\\n' + fence + 'json\\n' + JSON.stringify({subtasks:[{
    title:'实现',prompt:'实施方案',wave:1,workerId:'codex-main',ownedPaths:['server/src']}]}) + '\\n' + fence;
  send({type:'item.completed',item:{type:'agent_message',text:proposal}});
  send({type:'turn.completed',usage:{input_tokens:21,cached_input_tokens:2,output_tokens:5}});
}
`;

async function until<T>(read: () => T | undefined, label: string): Promise<T> {
  const end = Date.now() + 15_000;
  do {
    if (service.exitCode !== null) throw new Error('测试服务已退出：' + output);
    const result = read();
    if (result !== undefined) return result;
    await delay(25);
  } while (Date.now() < end);
  throw new Error('等待超时：' + label);
}

function traces(): Array<{ method: string; model?: string; effort?: string }> {
  return readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

before(async () => {
  const win = process.platform === 'win32';
  const wrapper = path.join(dir, win ? 'fake.cmd' : 'fake.sh');
  writeFileSync(path.join(dir, 'cli.cjs'), fake, 'utf8');
  writeFileSync(traceFile, '', 'utf8');
  writeFileSync(path.join(dir, 'config.toml'), 'default_model = "kimi-test"\n[models.kimi-test]\ndisplay_name = "测试模型"', 'utf8');
  writeFileSync(wrapper, win ? '@echo off\r\n"%HUB_TEST_NODE%" "%~dp0cli.cjs" %*\r\n'
    : '#!/bin/sh\nexec "$HUB_TEST_NODE" "$(dirname "$0")/cli.cjs" "$@"\n', { encoding: 'utf8', mode: 0o755 });
  const workers = store.listWorkers();
  workers.push(codexTestWorker(), { ...codexTestWorker('kimi-coder'), engine: 'kimi' });
  for (const worker of workers) {
    store.upsertWorker({ ...worker, commandPath: wrapper, envVars: {
      HUB_TEST_NODE: process.execPath, HUB_TEST_TRACE: traceFile, KIMI_CODE_HOME: dir, CODEX_HOME: dir,
    } });
  }
  repoId = store.createRepo({ name: '隔离模型验收', path: dir }).id;
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  service = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: { ...process.env, PORT: '0' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  service.stdout!.on('data', (chunk) => { output += chunk; });
  service.stderr!.on('data', (chunk) => { output += chunk; });
  origin = await until(() => output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], '监听动态端口');
});

after(async () => {
  if (service && service.exitCode === null && service.signalCode === null) {
    const closed = once(service, 'close');
    service.kill();
    await closed;
  }
  db.close();
  if (previousData === undefined) delete process.env.AGENT_HUB_DATA_DIR;
  else process.env.AGENT_HUB_DATA_DIR = previousData;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function api(route: string, method = 'GET', body?: object, expectedStatus = 200, requestOrigin = origin) {
  const response = await fetch(origin + '/api/' + route, {
    method, headers: { Origin: requestOrigin, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
  });
  const json = await response.json();
  assert.equal(response.status, expectedStatus, route + ' ' + JSON.stringify(json));
  return json;
}

function createTask() {
  return store.createTask({ repoId, title: '模型验收', requirement: '按本次模型执行', architectDriver: 'manual' });
}

test('服务启动探测一次目录，反复读取目录和强制刷新额度各自独立', async () => {
  await until(() => traces().some((row) => row.method === 'model/list') || undefined, '首次请求之前完成探测');
  const [first, second] = await Promise.all([api('cli/models'), api('cli/models')]);
  assert.deepEqual(first, second);
  assert.equal(first.engines.codex.models[0].id, 'rpc-model');
  assert.equal(first.engines.kimi.defaultModel, 'kimi-test');
  await api('cli/usage?refresh=1', 'GET', undefined, 403, 'https://other.invalid');
  assert.equal(traces().filter((row) => row.method === 'account/rateLimits/read').length, 0);
  const usage: CliUsageResponse = await api('cli/usage?refresh=1');
  assert.equal(usage.items.find((row) => row.engine === 'codex')?.windows[0].remainingPercent, 83);
  assert.equal(usage.items.find((row) => row.engine === 'agy')?.windows[0].remainingPercent, 62);
  assert.equal(usage.items.find((row) => row.engine === 'kimi')?.quotaStatus, 'unavailable');
  await api('cli/models');
  assert.equal(traces().filter((row) => row.method === 'model/list').length, 1);
});

test('工人默认配置落库且非法枚举返回 400', async () => {
  const before = store.getWorker('codex-main')!;
  await api('workers', 'POST', { ...before, model: '另一个配置' }, 403, 'https://other.invalid');
  assert.equal(store.getWorker(before.id)?.model, before.model);
  const saved = await api('workers', 'POST', { ...before, model: 'worker-default', reasoningEffort: 'medium' });
  assert.equal(saved.reasoningEffort, 'medium');
  await api('workers', 'POST', { ...before, reasoningEffort: 'invalid' }, 400);
  assert.equal(store.getWorker(before.id)?.model, 'worker-default');
  assert.equal(store.getWorker(before.id)?.reasoningEffort, 'medium');
});

test('待审与暂停状态的子任务模型可独立调整并校验版本和状态', async () => {
  const task = createTask();
  const proposal = store.publishProposal(task.id, { expectedVersion: 0, expectedStatus: 'NEW', proposalMarkdown: '实施方案',
    subtasks: [{ title: '核查', prompt: '执行核查', workerId: 'codex-main', wave: 1, ownedPaths: [] }] });
  const subtask = store.listSubtasks(task.id)[0];
  const route = 'subtasks/' + subtask.id;
  const version = proposal.task.proposalVersion;
  await api(route, 'PATCH', { proposalVersion: version, model: 'task-model', reasoningEffort: 'high' });
  const current = store.getSubtask(subtask.id)!;
  assert.deepEqual([current.model, current.reasoningEffort, current.reassignedFrom], ['task-model', 'high', null]);
  await api(route, 'PATCH', { proposalVersion: version, model: 'stale' }, 409);
  store.updateTask(task.id, { status: 'PAUSED_ATTENTION' });
  store.updateSubtask(subtask.id, { status: 'FAILED' });
  await api(route, 'PATCH', { model: 'recovery-model', reasoningEffort: 'low' });
  assert.equal(store.getSubtask(subtask.id)?.model, 'recovery-model');
  store.updateSubtask(subtask.id, { status: 'DONE' });
  await api(route, 'PATCH', { model: 'late-edit' }, 409);
});

test('排队对话的模型与强度从消息传到本轮 CLI 并按实测 Token 计入用量', async () => {
  const task = createTask();
  const route = 'tasks/' + task.id + '/chat';
  const input = { delivery: 'queue', workerId: 'codex-main', requestId: '排队', message: '诊断任务',
    model: 'once-model', reasoningEffort: 'xhigh' };
  await api(route, 'POST', { ...input, model: 7 }, 400);
  await api(route, 'POST', input, 202);
  const saved = store.getMessageByRequestId(task.id, input.requestId)!;
  assert.deepEqual([saved.model, saved.reasoningEffort], ['once-model', 'xhigh']);
  await until(() => store.getMessageByRequestId(task.id, input.requestId)?.deliveryStatus === 'completed' || undefined, '对话完成');
  const turn = traces().find((row) => row.method === 'turn/start');
  assert.deepEqual([turn?.model, turn?.effort], ['once-model', 'xhigh']);
  const row = await until(() => db.prepare('SELECT * FROM cli_usage_records WHERE task_id = ?').get(task.id), '对话用量入库');
  assert.deepEqual([row.source, row.model, row.reasoning_effort, row.input_tokens, row.cached_input_tokens, row.output_tokens],
    ['supervisor_chat', 'once-model', 'xhigh', 9, 2, 3]);
  const usage: CliUsageResponse = await api('cli/usage');
  const byModel = usage.items.find((item) => item.engine === 'codex')?.localStats.byModel.find((item) => item.model === 'once-model');
  assert.deepEqual([byModel?.runs, byModel?.inputTokens, byModel?.outputTokens], [1, 9, 3]);
});

test('规划请求校验强度并向模拟执行器传递本次覆盖值', async () => {
  const task = createTask();
  const route = 'tasks/' + task.id + '/plan';
  await api(route, 'POST', { workerId: 'codex-main', reasoningEffort: 'incorrect' }, 400);
  await api(route, 'POST', { workerId: 'codex-main', model: 'planner-model', reasoningEffort: 'low' });
  await until(() => store.getTask(task.id)?.status === 'PENDING_APPROVAL' || undefined, '发布模型生成的方案');
  const turn = traces().find((row) => row.method === 'exec');
  assert.deepEqual([turn?.model, turn?.effort], ['planner-model', 'model_reasoning_effort=low']);
  const row = db.prepare('SELECT * FROM cli_usage_records WHERE task_id = ?').get(task.id)!;
  assert.deepEqual([row.source, row.model, row.reasoning_effort, row.input_tokens, row.output_tokens],
    ['planner', 'planner-model', 'low', 21, 5]);
});
