import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { buildInvocation, runCliWorker, startSupervisorCli } from '../src/adapters/index.js';
import { startStandaloneChatCli } from '../src/adapters/standaloneChatCli.js';
import { openCli, resolveEffectiveModelConfig, spawnCli } from '../src/adapters/cliSupport.js';
import { readCliCommand, withCodexProbe } from '../src/adapters/cliProbe.js';
import {
  getCachedCliModelCatalog, getCliModelCatalog, initCliModelCatalog, resetCliModelCatalogForTest,
} from '../src/adapters/modelCatalog.js';
import type { WorkerProfile } from '../src/types.js';
import { parseCodexQuota, parseAgyQuota, getCliUsage, invalidateCliUsageCache, markCliQuotaExhausted, resetCliUsageForTest } from '../src/adapters/usageTracker.js';

function modelWorker(engine: WorkerProfile['engine'], id: string = engine): WorkerProfile {
  return {
    engine, id, name: '测试实例', commandPath: process.execPath, permission: 'workspace-write', model: '默认模型',
    reasoningEffort: 'medium', envVars: {}, extraArgs: [], systemPrompt: '', maxConcurrency: 1,
    status: 'AVAILABLE', lastError: null, createdAt: '',
  };
}

function runOptions(engine: WorkerProfile['engine']) {
  return { worker: modelWorker(engine), cwd: process.cwd(), prompt: '测试', onLog() {} };
}

for (const engine of ['codex', 'kimi'] as const) {
  test(`${engine} 旧配置的空路径会在执行、探测和监工启动前被拒绝`, async () => {
    for (const commandPath of ['', ' \t']) {
      const opts = { ...runOptions(engine), worker: { ...modelWorker(engine), commandPath }, onText() {} };
      const invalidCommand = /CLI 命令路径不能为空/;
      const launch = () => assert.fail('空路径不得启动 CLI');
      assert.throws(() => runCliWorker(opts, launch), invalidCommand);
      await assert.rejects(readCliCommand(opts.worker, []), invalidCommand);
      if (engine === 'codex') await assert.rejects(withCodexProbe(opts.worker, launch), invalidCommand);
      const result = await startSupervisorCli(opts, launch).result;
      assert.equal(result.exitCode, 1);
      assert.match(result.error ?? '', invalidCommand);
    }
  });
}

test('模型允许中文和空格，旧配置或请求中的控制字符会在启动 CLI 前被拒绝', () => {
  const worker = modelWorker('codex');
  assert.equal(resolveEffectiveModelConfig(worker, { model: ' 测试 Model ' }).model, '测试 Model');
  assert.throws(() => resolveEffectiveModelConfig(worker, { model: '模型\n名称' }), /单行文本/);
  assert.throws(() => resolveEffectiveModelConfig({ ...worker, model: '模型\0' }), /单行文本/);
});

test('剩余配额按实际窗口解析，保留套餐、Credits 和重置时刻', () => {
  const primary = { usedPercent: 17, windowDurationMins: 300, resetsAt: 1_800_000_000 };
  const secondary = { usedPercent: 90, windowDurationMins: 10080, resetsAt: 1_800_000_000_000 };
  const main = { limitId: 'codex', primary, secondary, planType: 'plus',
    credits: { hasCredits: true, unlimited: false, balance: '9.00' } };
  const result = parseCodexQuota({ rateLimits: main, rateLimitsByLimitId: { codex: main, extra: { primary } } });
  assert.deepEqual(result.windows.map((window) => window.remainingPercent), [83, 10, 83]);
  assert.equal(result.windows[0].resetsAt, new Date(1_800_000_000_000).toISOString());
  assert.equal(result.windows[1].resetsAt, result.windows[0].resetsAt);
  assert.equal(result.planType, 'plus');
  assert.deepEqual(result.credits, main.credits);
  const agy = parseAgyQuota({ command: { data: { groups: [{ name: '共享组', buckets: [
    { window: 'WEEKLY', remaining_fraction: 0.743, reset_time: '2026-12-12T00:00:00Z' },
    { name: '未报告', reset_time: '1970-01-01T00:00:00Z' },
  ] }] } } });
  assert.deepEqual(agy.windows, [{ label: '共享组 · WEEKLY', usedPercent: 25.7, remainingPercent: 74.3, resetsAt: '2026-12-12T00:00:00.000Z' }]);
});

test('实时配额合并并发请求，30 秒到期、强制刷新和执行后失效均重查，统计随请求更新', async () => {
  let now = 100;
  let calls = 0;
  resetCliUsageForTest(async () => {
    calls++;
    return parseCodexQuota({ rateLimits: { primary: { usedPercent: 92 } } });
  }, () => now);
  const workers = [modelWorker('codex'), modelWorker('kimi')];
  const base = { totalRuns: 0, totalInputTokens: 0, totalCachedInputTokens: 0, totalOutputTokens: 0, byModel: [], lastUsedAt: null };
  const stats = { codex: base, kimi: base, agy: base, custom: base };
  try {
    const [result] = await Promise.all([getCliUsage(workers, stats), getCliUsage(workers, stats)]);
    assert.equal(calls, 1);
    assert.deepEqual(result.items.map((item) => item.quotaStatus), ['partial', 'unavailable']);
    assert.equal(result.items[0].windows[0].remainingPercent, 8);
    stats.codex = { ...base, totalRuns: 4 };
    assert.equal((await getCliUsage(workers, stats)).items[0].localStats.totalRuns, 4);
    assert.equal(calls, 1);
    now += 30001;
    await getCliUsage(workers, stats);
    await getCliUsage(workers, stats, { forceRefresh: true });
    invalidateCliUsageCache('codex');
    await getCliUsage(workers, stats);
    assert.equal(calls, 4);
    const alternate = await getCliUsage([modelWorker('codex', '另一个账号')], stats);
    assert.equal(alternate.items[0].quotaWorkerId, '另一个账号');
    assert.equal(calls, 5);
    markCliQuotaExhausted('kimi');
    const kimi = (await getCliUsage(workers, stats)).items[1];
    assert.equal(kimi.quotaStatus, 'exhausted');
    assert.ok(kimi.lastQuotaErrorAt);
    assert.deepEqual(kimi.windows, []);
    resetCliUsageForTest(async () => { throw new Error('私有账户详情'); });
    markCliQuotaExhausted('codex', '上一轮耗尽', '复核');
    const shared = (await getCliUsage([...workers, modelWorker('codex', '复核')], stats)).items[0];
    assert.equal(shared.quotaStatus, 'unavailable');
    assert.equal(shared.lastQuotaErrorAt, null);
    const separate = (await getCliUsage([modelWorker('codex', '复核')], stats)).items[0];
    assert.equal(separate.quotaStatus, 'exhausted');
    const unavailable = (await getCliUsage(workers, stats)).items[0];
    assert.equal(unavailable.quotaStatus, 'unavailable');
    assert.equal(JSON.stringify(unavailable).includes('私有账户详情'), false);
  } finally {
    resetCliUsageForTest();
  }
});

test('模型目录并发与后续读取仅调用一次探测，单引擎异常保留其他目录', async (t) => {
  resetCliModelCatalogForTest();
  t.after(resetCliModelCatalogForTest);
  const workers = [modelWorker('codex'), modelWorker('codex', '复核'), modelWorker('agy'), modelWorker('custom')];
  const calls: string[] = [];
  const deps = {
    probe: async (worker: WorkerProfile) => {
      calls.push(worker.engine);
      if (worker.engine === 'agy') throw new Error('探测失败');
      return { source: 'cli' as const, models: [{ id: '本机模型', label: '本机模型' }] };
    },
  };
  const first = initCliModelCatalog(workers, deps);
  const second = initCliModelCatalog(workers, deps);
  const [catalog, repeated] = await Promise.all([first, second]);
  assert.deepEqual(calls.sort(), ['agy', 'codex']);
  assert.equal(repeated, catalog);
  assert.equal(await getCliModelCatalog(workers), catalog);
  assert.equal(await initCliModelCatalog([], deps), catalog);
  assert.equal(getCachedCliModelCatalog(), catalog);
  assert.deepEqual(catalog.engines.codex.workerIds, ['codex', '复核']);
  assert.equal(catalog.engines.codex.models[0].id, '本机模型');
  assert.equal(catalog.engines.agy.source, 'fallback');
  assert.ok(catalog.engines.agy.error);
  assert.deepEqual(catalog.engines.custom.models, []);
  assert.equal(calls.length, 2);
});

test('新建及续接 Codex、Kimi、Antigravity、自定义 CLI 按覆写、实例、CLI 顺序取值', () => {
  const overrides = { modelOverride: '本轮模型', reasoningEffortOverride: 'high' as const };
  for (const resumeSessionId of [undefined, '已保存的会话']) {
    const inv = buildInvocation({ ...runOptions('codex'), ...overrides, resumeSessionId }, '结果文件');
    assert.equal(inv.command, process.execPath);
    assert.equal(inv.args[inv.args.indexOf('-m') + 1], '本轮模型');
    assert.ok(inv.args.includes('model_reasoning_effort=high'));
    assert.ok(inv.args.indexOf('-m') < inv.args.length - 1);
    if (resumeSessionId) assert.ok(inv.args.indexOf('-m') < inv.args.indexOf('--'));
  }
  const explicit = { ...modelWorker('codex'), commandPath: 'codex' };
  assert.equal(buildInvocation({ ...runOptions('codex'), worker: explicit }, '').command, 'codex');
  const kimi = buildInvocation({ ...runOptions('kimi'), ...overrides }, '');
  assert.equal(kimi.command, process.execPath);
  assert.equal(kimi.args[kimi.args.indexOf('-m') + 1], '本轮模型');
  assert.deepEqual(kimi.env, { KIMI_MODEL_THINKING_EFFORT: 'high' });
  const agy = buildInvocation(runOptions('agy'), '');
  assert.equal(agy.args[agy.args.indexOf('--model') + 1], '默认模型');
  assert.equal(agy.args[agy.args.indexOf('--effort') + 1], 'medium');
  assert.equal(buildInvocation({ ...runOptions('agy'), modelOverride: 'gemini-pro-high' }, '').args.includes('--effort'), false);
  const custom = buildInvocation({ ...runOptions('custom'), ...overrides }, '');
  assert.deepEqual(custom.args, []);
  assert.deepEqual(custom.env, { AGENT_HUB_MODEL: '本轮模型', AGENT_HUB_REASONING_EFFORT: 'high' });
  const cliDefault = { ...modelWorker('codex'), model: '', reasoningEffort: '' as const };
  assert.deepEqual(resolveEffectiveModelConfig(cliDefault), { model: '', reasoningEffort: '' });
  assert.throws(() => resolveEffectiveModelConfig(cliDefault, { reasoningEffort: '无效' as never }), /推理强度/);
});

test('结构化配置优先于旧附加参数，Agy 固定档位按实际选择记账', () => {
  const opts = runOptions('codex');
  opts.worker.extraArgs = ['--model=old', '-m', 'other', '-c', 'model_reasoning_effort="max"',
    '--config=model="old"', '-c', 'history.persistence="none"'];
  const codex = buildInvocation(opts, '');
  assert.deepEqual(codex.args.slice(codex.args.indexOf('-m')), [
    '-m', '默认模型', '-c', 'model_reasoning_effort=medium', '-c', 'history.persistence="none"', '-',
  ]);
  const inherited = buildInvocation({ ...opts, worker: { ...opts.worker, model: '', reasoningEffort: '' } }, '');
  assert.ok(inherited.args.includes('--model=old'));
  assert.ok(inherited.args.includes('model_reasoning_effort="max"'));
  for (const [model, effective] of [['Gemini 4 (High)', 'high'], ['gemini-max', 'max'], ['Orchestrator (Carbon)', '']]) {
    const agy = runOptions('agy');
    agy.worker.extraArgs = ['--effort=low', '-model', 'old', '--sandbox'];
    assert.equal(resolveEffectiveModelConfig(agy.worker, { model, reasoningEffort: 'low' }).reasoningEffort, effective);
    const { args } = buildInvocation({ ...agy, modelOverride: model, reasoningEffortOverride: 'low' }, '');
    assert.deepEqual(args.slice(args.indexOf('--model')), ['--model', model, '--sandbox']);
  }
  const kimi = runOptions('kimi');
  kimi.worker.extraArgs = ['-m', 'old', '--no-thinking', '--skills-dir', 'skills'];
  const invocation = buildInvocation(kimi, '');
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf('-m')), ['-m', '默认模型', '--skills-dir', 'skills']);
  assert.equal(invocation.env?.KIMI_MODEL_THINKING_EFFORT, 'medium');
});

test('执行器读取 Codex、Kimi 和 Antigravity 公开的本轮 Token', async () => {
  for (const engine of ['codex', 'kimi', 'agy'] as const) {
    const usage = { input_tokens: 40, cached_input_tokens: 12, output_tokens: 8 };
    const frame = engine === 'agy' ? { event: 'result', result: { status: 'SUCCESS', usage } }
      : engine === 'codex' ? { type: 'turn.completed', usage } : { role: 'assistant', content: '已完成', usage };
    const result = await runCliWorker(runOptions(engine), (_inv, opts) => spawnCli({
      command: process.execPath, args: ['-e', 'process.stdout.write(process.argv[1])', JSON.stringify(frame)],
    }, opts));
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.usage, { inputTokens: 40, cachedInputTokens: 12, outputTokens: 8 });
  }
});

test('Codex 监工为新建和恢复会话传递本轮模型和强度，仅统计当前轮次', async () => {
  const script = `
    const assert = require('node:assert/strict');
    const send = (frame) => console.log(JSON.stringify(frame));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const {id, method, params} = JSON.parse(line);
      if (method === 'initialize') send({id, result: {}});
      if (method === 'thread/start' || method === 'thread/resume') {
        assert.equal(params.model, 'model-selected');
        send({id, result: { thread: {id: 'session'}, model: 'model-selected' }});
      }
      if (method === 'turn/start') {
        assert.equal(params.model, 'model-selected');
        assert.equal(params.effort, 'xhigh');
        send({id, result: {turn: {id: 'turn'}}});
        for (const [turnId, tokens, total] of [['previous', 999, 999], ['turn', 12, 300], ['turn', 6, 306]]) {
          send({method: 'thread/tokenUsage/updated', params: {threadId: 'session', turnId,
            tokenUsage: {last: {inputTokens: tokens}, total: {inputTokens: total}}}});
        }
        send({method: 'turn/completed', params: {threadId: 'session', turn: {id: 'turn',status:'completed'}}});
      }
    });`;
  for (const resumeSessionId of [null, 'session']) {
    const turn = startSupervisorCli({
      ...runOptions('codex'), resumeSessionId, modelOverride: 'model-selected', reasoningEffortOverride: 'xhigh', onText() {},
    }, (_inv, options, onFrame) => openCli({ command: process.execPath, args: ['-e', script] }, options, onFrame));
    const result = await turn.result;
    assert.equal(result.exitCode, 0, result.error);
    assert.deepEqual(result.usage, { inputTokens: 18, outputTokens: 0, cachedInputTokens: 0, model: 'model-selected' });
    await turn.dispose();
  }
});

test('Agy 无头模式为工作区外的附件目录附加去重后的 --add-dir，独立聊天也会透传', async () => {
  const cwd = process.cwd();
  const outsideA = path.resolve(cwd, '..', 'external-attachments-a');
  const outsideB = path.resolve(cwd, '..', 'external-attachments-b');
  const inside = path.join(cwd, 'nested');
  const inv = buildInvocation({
    ...runOptions('agy'),
    cwd,
    permissionOverride: 'read-only',
    readableDirs: [outsideA, outsideA, inside, cwd, outsideB],
  }, '');
  const added: string[] = [];
  for (let i = 0; i < inv.args.length; i++) {
    if (inv.args[i] === '--add-dir') added.push(inv.args[++i]);
  }
  assert.deepEqual(added, [outsideA, outsideB]);

  let seenArgs: string[] = [];
  const run = startStandaloneChatCli({
    worker: modelWorker('agy'),
    cwd,
    prompt: '查看附件',
    readableDirs: [outsideA],
    onEvent() {},
  }, (invocation, options, onFrame) => {
    seenArgs = invocation.args;
    const frame = { event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: '已读' } };
    return openCli({ command: process.execPath, args: ['-e', 'process.stdout.write(process.argv[1] + "\\n")', JSON.stringify(frame)] }, options, onFrame);
  });
  const result = await run.result;
  assert.equal(result.exitCode, 0, result.error);
  const idx = seenArgs.indexOf('--add-dir');
  assert.ok(idx >= 0);
  assert.equal(seenArgs[idx + 1], outsideA);
});
