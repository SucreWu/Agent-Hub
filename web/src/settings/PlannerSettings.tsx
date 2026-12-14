import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api';
import { FeedbackMessage, failure, type Feedback } from './shared';

const DEFAULT_PLANNER_PROMPT = [
  '你是架构师，请针对以下需求给出清晰可审批的技术方案和子任务拆解（只读分析，不要修改任何代码）。',
  '方案要求：',
  '1. 先阅读相关源码，说明现状分析与改动设计，不凭空臆造文件或接口。',
  '2. 按依赖关系合理拆分为波次（wave 1, wave 2...），每个子任务明确 ownedPaths 允许修改目录，避免多工人写冲突。',
  '3. 每个子任务必须有完整的 prompt 和可复核的 acceptance。kind 取 implement（开发）、review（只读审查）或 verify（只读验证，需要配置仓库验收命令）。开发必须列出 ownedPaths，可用 requiredPaths 指定必须变更的文件。审查和验证均有否决权，应放在所依赖的开发波次之后。',
  '4. 严格按工人权限分工：凡需要新增或修改代码、测试、文档的子任务（ownedPaths 非空），必须指派给 workspace-write 权限的工人，严禁指派给 read-only 工人；read-only 工人（如 codex-reviewer）仅可用于纯代码审查或只读验收节点（此时 ownedPaths 必须为 []）。',
].join('\n');

export function PlannerSettings() {
  const [prompt, setPrompt] = useState(DEFAULT_PLANNER_PROMPT);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  useEffect(() => {
    let active = true;
    void api<Record<string, string>>('/api/settings')
      .then((settings) => {
        if (!active) return;
        setPrompt(settings.plannerPrompt?.trim() || DEFAULT_PLANNER_PROMPT);
      })
      .catch((error) => {
        if (active) setFeedback(failure(error, '读取规划提示词失败'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPending(true);
    setFeedback(null);
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ plannerPrompt: prompt.trim() }),
      });
      setFeedback({ type: 'success', message: '已保存统一规划提示词，后续调用 agy / Codex / Kimi 出方案都会自动生效' });
    } catch (error) {
      setFeedback(failure(error, '保存规划提示词失败'));
    } finally {
      setPending(false);
    }
  };

  return (
    <form className="settings-form" onSubmit={(event) => void save(event)}>
      <h3>统一规划提示词（所有 CLI 共用）</h3>
      <p className="settings-hint">
        无论选择 agy、Codex 还是 Kimi 出方案，都会把下面这段提示词作为统一架构师规范发给对应 CLI；系统会自动在后面拼接「需求标题 / 详情 / 附件 / 可用工人列表 / 子任务 JSON 格式契约」。
      </p>
      <fieldset disabled={loading || pending}>
        <div className="settings-fields">
          <label className="settings-wide">
            规划提示词正文
            <textarea
              rows={10}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={DEFAULT_PLANNER_PROMPT}
            />
          </label>
        </div>
        <div className="settings-actions">
          <button className="btn primary" type="submit">{pending ? '正在保存…' : '保存提示词'}</button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setPrompt(DEFAULT_PLANNER_PROMPT);
              setFeedback({ type: 'success', message: '已恢复默认模板（点「保存提示词」生效）' });
            }}
          >
            恢复默认
          </button>
        </div>
      </fieldset>
      <FeedbackMessage feedback={feedback} />
    </form>
  );
}
