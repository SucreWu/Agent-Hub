import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  REASONING_EFFORTS, isReasoningEffort, type CliModelCatalog, type CliModelCatalogEntry,
  type CliModelOption, type EngineType, type NonEmptyReasoningEffort, type WorkerProfile,
} from '../types.js';
import { asRecord, asText } from './cliSupport.js';
import { CLI_PROBE_TIMEOUT_MS, readCliCommand, withCodexProbe } from './cliProbe.js';

type Metadata = Pick<CliModelCatalogEntry, 'models' | 'source'> &
  Partial<Pick<CliModelCatalogEntry, 'defaultModel' | 'supportedEfforts' | 'error'>>;
type Probe = (worker: WorkerProfile, signal: AbortSignal) => Promise<Metadata>;

const engines = ['codex', 'kimi', 'agy', 'custom'] as const;
const allEfforts = REASONING_EFFORTS.filter((level): level is NonEmptyReasoningEffort => level !== '');
const fallbackModels: Record<EngineType, string[]> = {
  codex: ['gpt-5.3-codex'], kimi: ['kimi-code/kimi-for-coding'], agy: ['gemini-3.1-pro-high'], custom: [],
};
let loading: Promise<CliModelCatalog> | null = null;
let cached: CliModelCatalog | null = null;

function supportedEfforts(value: unknown): NonEmptyReasoningEffort[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map((item) => asRecord(item)?.reasoningEffort ?? asRecord(item)?.effort ?? item);
  return allEfforts.filter((level) => items.includes(level));
}

function options(value: unknown): CliModelOption[] {
  if (!Array.isArray(value)) return [];
  const models: CliModelOption[] = [];
  for (const item of value) {
    const row = asRecord(item);
    if (row?.hidden === true || (row?.visibility && row.visibility !== 'list')) continue;
    const id = asText(row?.id ?? row?.slug ?? row?.model ?? item)?.trim();
    if (!id) continue;
    const effort = row?.defaultReasoningEffort ?? row?.default_reasoning_level ?? row?.defaultEffort;
    const levels = supportedEfforts(row?.supportedReasoningEfforts ?? row?.supported_reasoning_levels ?? row?.supportedEfforts);
    models.push({
      id, label: asText(row?.displayName ?? row?.display_name ?? row?.label ?? row?.name) || id,
      ...(row?.isDefault === true && { isDefault: true }),
      ...(levels && { supportedEfforts: levels }),
      ...(isReasoningEffort(effort) && effort && { defaultEffort: effort }),
    });
  }
  return models;
}

async function localText(filename: string, signal: AbortSignal): Promise<string> {
  try {
    const info = await stat(filename);
    if (info.isFile() && info.size <= 8 * 1024 * 1024) return await readFile(filename, { encoding: 'utf8', signal });
  } catch {
    // 配置缺失或不可读时继续使用其他模型来源。
  }
  return '';
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

// 只提取根节点和模型段中的公开元数据，其他 TOML 字段和值均不进入返回对象。
function tomlModels(content: string, engine: 'kimi' | 'codex'): Metadata {
  const models: CliModelOption[] = [];
  let defaultModel: string | null = null;
  let current: CliModelOption | undefined;
  let section = '';
  let thinkingEffort: NonEmptyReasoningEffort | undefined;
  let multiline = '';
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (multiline) {
      if (line.includes(multiline)) multiline = '';
      continue;
    }
    const longString = /^[^#=]+?=\s*("""|''')/.exec(line);
    if (longString) {
      if (!line.slice(longString[0].length).includes(longString[1])) multiline = longString[1];
      continue;
    }
    if (line.startsWith('[')) {
      section = line.replace(/\s*#.*$/, '').trim();
      current = undefined;
      const name = /^\[models\.(?:"([^"]+)"|'([^']+)'|([\w-]+))\]$/.exec(section);
      if (engine === 'kimi' && name) {
        const id = name[1] ?? name[2] ?? name[3];
        current = { id, label: id };
        models.push(current);
      }
      continue;
    }
    const field = /^(model|default_model|display_name|default_effort|effort|support_efforts)\s*=\s*(.+)$/.exec(line);
    if (!field) continue;
    const value = /^(?:"([^"]+)"|'([^']+)')\s*(?:#.*)?$/.exec(field[2]);
    const scalar = value?.[1] ?? value?.[2];
    if (!section && scalar && field[1] === (engine === 'kimi' ? 'default_model' : 'model')) {
      defaultModel = scalar;
    } else if (current && field[1] === 'display_name' && scalar) {
      current.label = scalar;
    } else if (current && field[1] === 'support_efforts' && field[2].startsWith('[')) {
      current.supportedEfforts = supportedEfforts(Array.from(field[2].matchAll(/["']([\w]+)["']/g), (match) => match[1]));
    } else if (isReasoningEffort(scalar) && scalar !== '' && (field[1] === 'default_effort' || field[1] === 'effort')) {
      if (current) current.defaultEffort = scalar;
      else if (section === '[thinking]') thinkingEffort = scalar;
    }
  }
  if (defaultModel) {
    let model = models.find((item) => item.id === defaultModel);
    if (!model) {
      model = { id: defaultModel, label: defaultModel };
      models.push(model);
    }
    model.isDefault = true;
    if (thinkingEffort) model.defaultEffort ??= thinkingEffort;
  }
  return { models, defaultModel, source: 'config' };
}

async function configuredModels(worker: WorkerProfile, signal: AbortSignal): Promise<Metadata | undefined> {
  const home = os.homedir();
  if (worker.engine === 'kimi') {
    const dirs = [worker.envVars.KIMI_CODE_HOME, process.env.KIMI_CODE_HOME, path.join(home, '.kimi-code'), path.join(home, '.kimi')];
    for (const dir of new Set(dirs)) {
      if (!dir) continue;
      const config = tomlModels(await localText(path.join(dir, 'config.toml'), signal), 'kimi');
      if (config.models.length) return config;
    }
  } else if (worker.engine === 'codex') {
    const dir = worker.envVars.CODEX_HOME || process.env.CODEX_HOME || path.join(home, '.codex');
    const [cache, config] = await Promise.all(['models_cache.json', 'config.toml'].map((name) => localText(path.join(dir, name), signal)));
    const metadata = tomlModels(config, 'codex');
    const models = options(asRecord(parseJson(cache))?.models);
    if (models.length) {
      const configured = metadata.models[0];
      if (configured) {
        const cachedModel = models.find((item) => item.id === configured.id);
        if (cachedModel) cachedModel.isDefault = true;
        else models.push(configured);
      }
      return { ...metadata, models };
    }
    if (metadata.models.length) return metadata;
  } else if (worker.engine === 'agy') {
    const settings = asRecord(parseJson(await localText(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), signal)));
    const id = asText(settings?.model ?? settings?.defaultModel ?? settings?.modelId);
    if (id) return { defaultModel: id, models: [{ id, label: id, isDefault: true }], source: 'config' };
  }
}

function agyModels(output: string): CliModelOption[] {
  const json = parseJson(output);
  if (json) return options(asRecord(json)?.models ?? asRecord(json)?.data ?? json);
  const models: CliModelOption[] = [];
  for (const text of output.split(/\r?\n/)) {
    const line = text.replace(/\x1b\[[\d;]*m/g, '').trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '');
    if (!line || /^(?:Fetching|Available|Usage:|Model\s+(?:ID|Name|Label)|ID\s+|[-=─]+$)/i.test(line)) continue;
    const fields = line.replace(/^\||\|$/g, '').trim().split(/\s*\|\s*|\t+|\s{2,}/);
    const first = fields[0].replace(/\s*\(default\)\s*$/i, '').trim();
    // 支持裸模型标识、带展示名的表格，以及 CLI 接受的模型展示名。
    if (!/^[a-z][\w.\-/:]+$/i.test(first) && !/^(?:Gemini|Claude|GPT|Orchestrator)\b[\w .()\-]+$/i.test(first)) continue;
    const fixed = allEfforts.find((level) => first.toLowerCase().endsWith('-' + level) || first.toLowerCase().endsWith('(' + level + ')'));
    const levels = allEfforts.filter((level) => new RegExp('\\b' + level + '\\b', 'i').test(fields.slice(2).join(' ')));
    models.push({ id: first, label: fields[1] || first, ...(/\(default\)/i.test(line) && { isDefault: true }),
      ...(levels.length > 0 && { supportedEfforts: levels }), ...(fixed && { defaultEffort: fixed, supportedEfforts: [fixed] }),
      ...(/orchestrator/i.test(first) && { supportedEfforts: [] }) });
  }
  return models;
}

async function probeCli(worker: WorkerProfile): Promise<CliModelOption[]> {
  if (worker.engine === 'agy') return agyModels(await readCliCommand(worker, ['models']));
  return withCodexProbe(worker, async (call) => {
    const models: CliModelOption[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await call('model/list', { limit: 100, ...(cursor && { cursor }) });
      models.push(...options(page.data));
      cursor = asText(page.nextCursor);
      if (cursor && cursors.has(cursor)) break;
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return models;
  });
}

function fallback(engine: EngineType): Metadata {
  return {
    models: fallbackModels[engine].map((id) => ({ id, label: id })), source: 'fallback',
    ...(engine !== 'custom' && { error: '未能取得已安装 CLI 的模型目录，当前显示内置候选，可手动输入模型。' }),
  };
}

async function loadEngine(engine: EngineType, workers: readonly WorkerProfile[], loadedAt: string, probe?: Probe): Promise<CliModelCatalogEntry> {
  const instances = workers.filter((worker) => worker.engine === engine);
  const worker = instances.find((item) => item.status === 'AVAILABLE') ?? instances[0];
  let metadata = fallback(engine);
  if (worker && engine !== 'custom') {
    const controller = new AbortController();
    let configured: Metadata | undefined;
    const config = probe ? Promise.resolve(undefined) : configuredModels(worker, controller.signal).then((value) => configured = value);
    const collect = async (): Promise<Metadata> => {
      if (probe) return probe(worker, controller.signal);
      if (engine !== 'kimi') {
        const models = await probeCli(worker).catch(() => []);
        if (models.length) {
          const defaultModel = models.find((item) => item.isDefault)?.id ?? (await config)?.defaultModel;
          return { models, source: 'cli', defaultModel };
        }
      }
      return await config ?? fallback(engine);
    };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<Metadata>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(configured ?? fallback(engine));
      }, CLI_PROBE_TIMEOUT_MS);
    });
    try {
      metadata = await Promise.race([collect(), deadline]);
    } catch {
      metadata = configured ?? fallback(engine);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    engine, workerIds: instances.map((item) => item.id), loadedAt,
    supportedEfforts: [...allEfforts], ...metadata,
    defaultModel: metadata.defaultModel ?? metadata.models.find((item) => item.isDefault)?.id ?? null,
  };
}

export function initCliModelCatalog(workers: readonly WorkerProfile[], deps: { probe?: Probe } = {}): Promise<CliModelCatalog> {
  if (!loading) {
    const loadedAt = new Date().toISOString();
    loading = Promise.allSettled(engines.map((engine) => loadEngine(engine, workers, loadedAt, deps.probe))).then((results) => {
      const entries = results.map((result, index) => {
        if (result.status === 'fulfilled') return [result.value.engine, result.value];
        const engine = engines[index];
        return [engine, { engine, workerIds: workers.filter((worker) => worker.engine === engine).map((worker) => worker.id),
          loadedAt, defaultModel: null, supportedEfforts: [...allEfforts], ...fallback(engine) }];
      });
      cached = { loadedAt, engines: Object.fromEntries(entries) as CliModelCatalog['engines'] };
      return cached;
    });
  }
  return loading;
}

export function getCliModelCatalog(workers: readonly WorkerProfile[] = []): Promise<CliModelCatalog> {
  return loading ?? initCliModelCatalog(workers);
}

export function getCachedCliModelCatalog(): CliModelCatalog | null {
  return cached;
}

export function resetCliModelCatalogForTest(): void {
  loading = null;
  cached = null;
}

