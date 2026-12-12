import { useId, useState } from 'react';
import {
  REASONING_EFFORT_LABELS, type CliModelCatalog, type ModelConfig, type NonEmptyReasoningEffort,
  type ReasoningEffort, type WorkerProfile,
} from './api';

interface ModelControlsProps extends ModelConfig {
  engine: WorkerProfile['engine'];
  catalog?: CliModelCatalog | null;
  inheritedModel?: string;
  inheritedEffort?: ReasoningEffort;
  mode?: 'default-config' | 'override';
  compact?: boolean;
  disabled?: boolean;
  modelLabel?: string;
  effortLabel?: string;
  restrictEfforts?: boolean;
  onChange: (next: ModelConfig) => void;
}

const allEfforts: NonEmptyReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function modelEfforts(engine: WorkerProfile['engine'], catalog: CliModelCatalog | null | undefined, model: string) {
  const entry = catalog?.engines[engine];
  const effective = model.trim() || entry?.defaultModel || '';
  const selected = entry?.models.find((option) => option.id === effective);
  // 与 Agy 的 CLI 参数规则一致，模型标识中的固定档位优先于工人配置。
  const agyLevel = /(?:[-:]|\s*\()(none|low|medium|high|xhigh|max)\)?$/i.exec(effective)?.[1].toLowerCase();
  const fixed: ReasoningEffort | undefined = engine === 'agy'
    ? /\borchestrator\b/i.test(effective) || agyLevel === 'none' ? '' : allEfforts.find((level) => level === agyLevel)
    : undefined;
  return { fixed, options: selected?.supportedEfforts ?? entry?.supportedEfforts ?? allEfforts };
}

export function ModelControls({
  engine, catalog, model, reasoningEffort, inheritedModel, inheritedEffort, mode = 'override',
  compact, disabled, modelLabel, effortLabel, restrictEfforts, onChange,
}: ModelControlsProps) {
  const id = useId();
  const [editor, setEditor] = useState<{ engine: string; custom: boolean } | null>(null);
  const entry = catalog?.engines[engine];
  const models = entry?.models ?? [];
  const knownModel = models.some((option) => option.id === model);
  const custom = editor?.engine === engine ? editor.custom : Boolean(model && !knownModel);
  const isDefault = mode === 'default-config';
  const defaultLabel = isDefault ? '跟随 CLI 默认' : '跟随工人默认';
  const effectiveModel = model || (!isDefault && inheritedModel) || entry?.defaultModel;
  const selected = models.find((option) => option.id === effectiveModel);
  const efforts = selected?.supportedEfforts ?? entry?.supportedEfforts ?? allEfforts;
  const strict = restrictEfforts ? modelEfforts(engine, catalog, effectiveModel || '') : undefined;
  const fixed = strict?.fixed;
  const choices = strict?.options ??
    (reasoningEffort && !efforts.includes(reasoningEffort) ? [...efforts, reasoningEffort] : efforts);
  const defaultModel = !isDefault && inheritedModel;
  const defaultEffort = !isDefault && inheritedEffort;
  const customValue = `${id}-custom`;

  const changeModel = (next: string) => {
    const rules = restrictEfforts ? modelEfforts(engine, catalog, next || inheritedModel || '') : undefined;
    const resetEffort = rules && (rules.fixed !== undefined || reasoningEffort && !rules.options.includes(reasoningEffort));
    onChange({ model: next, reasoningEffort: resetEffort ? '' : reasoningEffort });
  };

  return (
    <div className={`model-controls${compact ? ' compact' : ''}`}>
      <div className="model-control-field">
        <label htmlFor={`${id}-model`}>{modelLabel ?? (isDefault ? '默认模型' : '模型')}</label>
        {custom ? (
          <div className="model-custom">
            <input id={`${id}-model`} name="model" aria-label="自定义模型" value={model} disabled={disabled}
              placeholder="输入模型 ID" spellCheck={false}
              onChange={(event) => {
                setEditor({ engine, custom: true });
                changeModel(event.target.value);
              }} />
            <button className="btn compact" type="button" disabled={disabled}
              onClick={() => setEditor({ engine, custom: false })}>返回列表</button>
          </div>
        ) : (
          <select id={`${id}-model`} name="model" value={model} disabled={disabled} onChange={(event) => {
            if (event.target.selectedOptions[0]?.hasAttribute('data-custom')) {
              setEditor({ engine, custom: true });
            } else {
              changeModel(event.target.value);
            }
          }}>
            <option value="">{defaultLabel}{defaultModel ? `（${defaultModel}）` : ''}</option>
            {models.map((option) => (
              <option key={option.id} value={option.id}>{option.label || option.id}{option.isDefault ? '（CLI 默认）' : ''}</option>
            ))}
            {model && !knownModel && <option value={model}>{model}</option>}
            <option value={customValue} data-custom="">自定义模型…</option>
          </select>
        )}
      </div>
      <div className="model-control-field">
        <label htmlFor={`${id}-effort`}>{effortLabel ?? (isDefault ? '默认推理强度' : '推理强度')}</label>
        {fixed !== undefined ? (
          <select id={`${id}-effort`} name="reasoningEffort" value={fixed} disabled>
            <option value={fixed}>{fixed ? `固定档位 · ${REASONING_EFFORT_LABELS[fixed]}` : '由模型决定'}</option>
          </select>
        ) : <select id={`${id}-effort`} name="reasoningEffort"
          value={strict && reasoningEffort && !choices.includes(reasoningEffort) ? '' : reasoningEffort}
          disabled={disabled || Boolean(strict && choices.length === 0)}
          onChange={(event) => onChange({ model, reasoningEffort: event.target.value as ReasoningEffort })}>
          <option value="" disabled={Boolean(strict && defaultEffort && !choices.includes(defaultEffort))}>
            {strict && choices.length === 0 ? '模型未提供可选档位' :
              `${defaultLabel}${defaultEffort ? `（${REASONING_EFFORT_LABELS[defaultEffort]}）` : ''}`}
          </option>
          {choices.map((effort) => <option key={effort} value={effort}>{REASONING_EFFORT_LABELS[effort]}</option>)}
        </select>}
      </div>
      {isDefault && !compact && entry && entry.source !== 'cli' && engine !== 'custom' && (
        <p className="settings-hint">{entry.source === 'config' ? '候选模型来自本机配置。' : '已使用备用模型列表。'}{entry.error}</p>
      )}
    </div>
  );
}
