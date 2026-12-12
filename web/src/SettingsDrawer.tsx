import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { CliModelCatalog, RepoRecord, SiyuanGroup, WorkerProfile } from './api';
import { RepoSettings } from './settings/RepoSettings';
import { WorkerSettings } from './settings/WorkerSettings';
import { PlannerSettings } from './settings/PlannerSettings';
import { SiyuanSettings } from './settings/SiyuanSettings';

const tabs = [
  { id: 'repos', label: '受管仓库' },
  { id: 'workers', label: '工人实例池' },
  { id: 'planner', label: '规划提示词' },
  { id: 'siyuan', label: '思源笔记' },
] as const;

type SettingsTab = typeof tabs[number]['id'];

interface SettingsDrawerProps {
  modelCatalog?: CliModelCatalog | null;
  repos: RepoRecord[];
  workers: WorkerProfile[];
  onRepoSaved: (repo: RepoRecord) => void;
  onRepoDeleted?: (repoId: string) => void;
  onWorkerSaved: (worker: WorkerProfile) => void;
  /** 思源分组保存成功后回调，供工作台重新拉取分组配置。 */
  onSiyuanGroupsSaved?: (groups: SiyuanGroup[]) => void;
  onClose: () => void;
}

export function SettingsDrawer({ repos, workers, modelCatalog, onRepoSaved, onRepoDeleted, onWorkerSaved, onSiyuanGroupsSaved, onClose }: SettingsDrawerProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>('repos');
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const handleTabKeys = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    setActiveTab(tabs[next].id);
    dialogRef.current?.querySelector<HTMLButtonElement>(`#settings-tab-${tabs[next].id}`)?.focus();
  };

  return (
    <dialog
      ref={dialogRef}
      className="settings-drawer"
      aria-labelledby="settings-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="settings-shell">
        <header className="settings-header">
          <h2 id="settings-title">设置</h2>
          <button className="btn" type="button" onClick={onClose}>关闭</button>
        </header>
        <div className="settings-tabs" role="tablist" aria-label="设置类别">
          {tabs.map(({ id, label }, index) => (
            <button
              key={id}
              id={`settings-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              aria-controls={`settings-panel-${id}`}
              tabIndex={activeTab === id ? 0 : -1}
              onClick={() => setActiveTab(id)}
              onKeyDown={(event) => handleTabKeys(event, index)}
            >{label}</button>
          ))}
        </div>
        <div className="settings-body">
          <div role="tabpanel" id="settings-panel-repos" aria-labelledby="settings-tab-repos" hidden={activeTab !== 'repos'}>
            <RepoSettings active={activeTab === 'repos'} repos={repos} onSaved={onRepoSaved} onDeleted={onRepoDeleted} />
          </div>
          <div role="tabpanel" id="settings-panel-workers" aria-labelledby="settings-tab-workers" hidden={activeTab !== 'workers'}>
            <WorkerSettings workers={workers} modelCatalog={modelCatalog} onSaved={onWorkerSaved} />
          </div>
          <div role="tabpanel" id="settings-panel-planner" aria-labelledby="settings-tab-planner" hidden={activeTab !== 'planner'}>
            <PlannerSettings />
          </div>
          <div role="tabpanel" id="settings-panel-siyuan" aria-labelledby="settings-tab-siyuan" hidden={activeTab !== 'siyuan'}>
            <SiyuanSettings onSiyuanGroupsSaved={onSiyuanGroupsSaved} />
          </div>
        </div>
      </div>
    </dialog>
  );
}
