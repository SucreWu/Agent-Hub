import { useRef, useState } from 'react';
import type { TaskRecord } from './api';

interface ApprovalPanelProps {
  disabled: boolean;
  snapshot?: TaskRecord['approvalSnapshot'];
  onDecision: (decision: 'approve' | 'reject', comment: string, allowUnverified?: boolean) => Promise<boolean>;
}

export function ApprovalPanel({ disabled, snapshot, onDecision }: ApprovalPanelProps) {
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState<'approve' | 'reject' | null>(null);
  const submittingRef = useRef(false);
  const [confirmed, setConfirmed] = useState(false);
  const unverified = Boolean(snapshot && !snapshot.verifyCommand);
  const blockApproval = snapshot === null || (unverified && !confirmed);
  const locked = disabled || submitting !== null;

  async function submit(decision: 'approve' | 'reject') {
    if (locked || submittingRef.current || (decision === 'approve' && blockApproval)) return;
    submittingRef.current = true;
    setSubmitting(decision);
    try {
      if (await onDecision(decision, comment, decision === 'approve' && unverified && confirmed)) setComment('');
    } finally {
      submittingRef.current = false;
      setSubmitting(null);
    }
  }

  return (
    <div className="control-stack">
      {snapshot === null && <p className="action-feedback error">旧方案缺少审批快照，请打回并重新发布。</p>}
      {snapshot && (
        <div className="approval-snapshot">
          <div>目标 <code>{snapshot.targetBranch}</code> · 附件 {snapshot.attachmentCount} 份</div>
          {snapshot.targetSha && <div>基线 <code title={snapshot.targetSha}>{snapshot.targetSha.slice(0, 12)}</code></div>}
          <div>验收命令 <code>{snapshot.verifyCommand || '未配置'}</code></div>
          {snapshot.overlaps.map((message) => <div key={message} className="action-feedback error">{message}</div>)}
          {unverified && (
            <label>
              <input type="checkbox" disabled={locked} checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)} />
              我同意本轮跳过命令验证，其他检查通过后自动合入本地目标分支
            </label>
          )}
        </div>
      )}
      <textarea
        rows={4}
        aria-label="审批意见"
        placeholder="填写审批意见或打回修改要求（可选）..."
        value={comment}
        disabled={locked}
        onChange={(event) => setComment(event.target.value)}
      />
      <button className="btn success" type="button" disabled={locked || blockApproval} onClick={() => void submit('approve')}>
        {submitting === 'approve' ? '正在提交批准…' : '✓ 批准方案并自动执行'}
      </button>
      <button className="btn danger" type="button" disabled={locked} onClick={() => void submit('reject')}>
        {submitting === 'reject' ? '正在提交打回…' : '✕ 打回修改'}
      </button>
    </div>
  );
}
