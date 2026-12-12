import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api';
import type { CliModelCatalog, ModelConfig, WorkerProfile } from '../api';
import { ModelControls } from '../ModelControls';
import { FeedbackMessage, failure, field, type Feedback } from './shared';

function parseEnvVars(json: string): Record<string, string> {
  const message = '环境变量必须是 JSON 对象，且每个值都必须是字符串';
  let values: unknown;
  try {
    values = JSON.parse(json || '{}');
  } catch {
    throw new Error(message);
  }
  if (typeof values !== 'object' || values === null || Array.isArray(values) ||
      Object.values(values).some((value) => typeof value !== 'string')) {
    throw new Error(message);
  }
  return values as Record<string, string>;
}

interface WorkerFormProps {
  modelCatalog?: CliModelCatalog | null;
  worker: WorkerProfile | undefined;
  workers: WorkerProfile[];
  pending: boolean;
  onPending: (pending: boolean) => void;
  onSaved: (worker: WorkerProfile) => void;
}

export interface WorkerSettingsProps {
  modelCatalog?: CliModelCatalog | null;
  workers: WorkerProfile[];
  onSaved: (worker: WorkerProfile) => void;
}

function WorkerForm({ worker, workers, pending, onPending, onSaved, modelCatalog }: WorkerFormProps) {
  const [engine, setEngine] = useState(worker?.engine ?? 'codex');
  const [config, setConfig] = useState<ModelConfig>({
    model: worker?.model ?? '', reasoningEffort: worker?.reasoningEffort ?? '',
  });
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const requiresCommand = engine !== 'agy';

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const id = worker?.id ?? field(data, 'id');
    const name = field(data, 'name');
    const commandPath = field(data, 'commandPath');
    const maxConcurrency = Number(field(data, 'maxConcurrency'));
    if (!id || !name || !Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
      setFeedback({ type: 'error', message: '请填写实例 ID、名称和大于零的整数并发数' });
      return;
    }
    if (requiresCommand && !commandPath) {
      setFeedback({ type: 'error', message: '请填写 CLI 命令路径' });
      return;
    }
    if (!worker && workers.some((item) => item.id === id)) {
      setFeedback({ type: 'error', message: '实例 ID 已存在，请选择该实例编辑或填写新的 ID' });
      return;
    }
    onPending(true);
    setFeedback(null);
    try {
      const saved = await api<WorkerProfile>('/api/workers', {
        method: 'POST',
        body: JSON.stringify({
          id,
          name,
          engine,
          commandPath,
          model: config.model.trim(),
          reasoningEffort: config.reasoningEffort,
          permission: field(data, 'permission'),
          maxConcurrency,
          envVars: parseEnvVars(field(data, 'envVars')),
          extraArgs: worker?.extraArgs ?? [],
          systemPrompt: field(data, 'systemPrompt'),
        }),
      });
      onSaved(saved);
    } catch (error) {
      setFeedback(failure(error, '保存工人实例失败'));
    } finally {
      onPending(false);
    }
  };

  return (
    <form className="settings-form" onSubmit={(event) => void save(event)}>
      <h3>{worker ? '编辑工人实例' : '新增工人实例'}</h3>
      <fieldset disabled={pending}>
        <div className="settings-fields">
          <label>
            实例 ID
            <input name="id" defaultValue={worker?.id} placeholder="codex-reviewer" readOnly={!!worker} required />
          </label>
          <label>
            实例名称
            <input name="name" defaultValue={worker?.name} required />
          </label>
          <label>
            引擎
            <select name="engine" value={engine} onChange={(event) => {
              setEngine(event.target.value as WorkerProfile['engine']);
              setConfig({ model: '', reasoningEffort: '' });
            }}>
              <option value="codex">Codex</option>
              <option value="kimi">Kimi</option>
              <option value="agy">Antigravity（agy）</option>
              {worker?.engine === 'custom' && <option value="custom">自定义</option>}
            </select>
          </label>
          <label>
            并发上限
            <input name="maxConcurrency" type="number" min={1} step={1} defaultValue={worker?.maxConcurrency ?? 1} required />
          </label>
          <label>
            权限
            <select name="permission" defaultValue={worker?.permission ?? 'read-only'}>
              <option value="read-only">只读</option>
              <option value="workspace-write">工作区可写</option>
            </select>
          </label>
          <ModelControls key={engine} engine={engine} catalog={modelCatalog} {...config}
            mode="default-config" disabled={pending} onChange={setConfig} />
          <label className="settings-wide">
            CLI 命令路径
            <input name="commandPath" defaultValue={worker?.commandPath} required={requiresCommand}
              placeholder={requiresCommand ? '填写本机可执行文件路径' : '留空使用引擎默认命令'} />
          </label>
          <label className="settings-wide">
            系统提示词（systemPrompt）
            <textarea
              name="systemPrompt"
              rows={4}
              defaultValue={worker?.systemPrompt ?? ''}
              placeholder="为该 CLI 实例配置专属角色人设、编码规范或约束（会拼在每次任务/规划提示词最前面）"
            />
          </label>
          <label className="settings-wide">
            环境变量（JSON）
            <textarea name="envVars" rows={4} spellCheck={false} className="settings-code" defaultValue={JSON.stringify(worker?.envVars ?? {}, null, 2)} />
          </label>
        </div>
        <div className="settings-actions">
          <button className="btn primary" type="submit">{pending ? '正在保存…' : worker ? '保存实例' : '添加实例'}</button>
        </div>
      </fieldset>
      <FeedbackMessage feedback={feedback} />
    </form>
  );
}

export function WorkerSettings({ workers, onSaved, modelCatalog }: WorkerSettingsProps) {
  const [selectedId, setSelectedId] = useState(workers[0]?.id ?? '');
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const worker = workers.find((item) => item.id === selectedId);

  const selectWorker = (id: string) => {
    setFeedback(null);
    setSelectedId(id);
  };

  return (
    <>
      <div className="settings-worker-choice">
        <label>
          已注册实例
          <select value={selectedId} disabled={pending} onChange={(event) => selectWorker(event.target.value)}>
            <option value="">{workers.length ? '选择实例编辑' : '暂无已注册实例'}</option>
            {workers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {item.id} ({item.engine}{item.model || item.reasoningEffort
                  ? ` · ${item.model || '默认模型'}${item.reasoningEffort ? ` / ${item.reasoningEffort}` : ''}` : ''})
              </option>
            ))}
          </select>
        </label>
        <button className="btn" type="button" disabled={pending || !selectedId} onClick={() => selectWorker('')}>
          新增实例
        </button>
      </div>
      <WorkerForm
        key={worker?.id ?? ''}
        modelCatalog={modelCatalog}
        worker={worker}
        workers={workers}
        pending={pending}
        onPending={(saving) => {
          if (saving) setFeedback(null);
          setPending(saving);
        }}
        onSaved={(saved) => {
          onSaved(saved);
          setSelectedId(saved.id);
          setFeedback({ type: 'success', message: `已保存工人实例「${saved.name}」` });
        }}
      />
      <FeedbackMessage feedback={feedback} />
    </>
  );
}
