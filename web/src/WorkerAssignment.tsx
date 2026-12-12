export interface WorkerAssignmentRecord {
  workerId: string;
  reassignedFrom?: string | null;
  reassignedAt?: string | null;
}

export function WorkerAssignment({ workerId, reassignedFrom, reassignedAt }: WorkerAssignmentRecord) {
  if (!reassignedFrom) return null;

  return (
    <span className="worker-assignment" title={reassignedAt ? `转派时间 ${reassignedAt}` : undefined}>
      <s className="assignment-previous">{reassignedFrom}</s>
      <span className="badge reassigned-badge">已转派</span>
      <span className="assignment-target">
        <span className="assignment-arrow" aria-hidden="true">→</span>
        <span>{workerId}</span>
      </span>
    </span>
  );
}
