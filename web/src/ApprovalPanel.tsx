import { useRef, useState } from 'react';

interface ApprovalPanelProps {
  disabled: boolean;
  onDecision: (decision: 'approve' | 'reject', comment: string) => Promise<boolean>;
}

export function ApprovalPanel({ disabled, onDecision }: ApprovalPanelProps) {
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState<'approve' | 'reject' | null>(null);
  const submittingRef = useRef(false);
  const locked = disabled || submitting !== null;

  async function submit(decision: 'approve' | 'reject') {
    if (locked || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(decision);
    try {
      if (await onDecision(decision, comment)) setComment('');
    } finally {
      submittingRef.current = false;
      setSubmitting(null);
    }
  }

  return (
    <div className="control-stack">
      <textarea
        rows={4}
        aria-label="审批意见"
        placeholder="填写审批意见或打回修改要求（可选）..."
        value={comment}
        disabled={locked}
        onChange={(event) => setComment(event.target.value)}
      />
      <button className="btn success" type="button" disabled={locked} onClick={() => void submit('approve')}>
        {submitting === 'approve' ? '正在提交批准…' : '✓ 批准方案并自动执行'}
      </button>
      <button className="btn danger" type="button" disabled={locked} onClick={() => void submit('reject')}>
        {submitting === 'reject' ? '正在提交打回…' : '✕ 打回修改'}
      </button>
    </div>
  );
}
