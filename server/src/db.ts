import { randomUUID } from 'node:crypto';
import { inputSnapshot, kindOf, overlappingScopes } from './inputPolicy.js';
import type { ApprovalSnapshot } from './types.js';
import fs from 'node:fs';
import path from 'node:path';
import { HUB_ROOT, resolveRuntimeDir } from './runtimePaths.js';
import { DatabaseSync } from 'node:sqlite';
import { isCliModel, isReasoningEffort } from './types.js';
import type {
  ChatAttachmentMetadata,
  ChatSession,
  CliLocalUsageStats,
  CliUsageRecord,
  CliUsageRecordInput,
  EngineType,
  EnqueueMessageInput,
  MergeConflictInfo,
  ProposalExpectation,
  ProposalSubtaskInput,
  ReasoningEffort,
  RepoRecord,
  RunLogEntry,
  Settings,
  SiyuanPulledDoc,
  SiyuanTaskBinding,
  SiyuanTaskGroup,
  SiyuanTaskSnapshot,
  StoredTurn,
  SubtaskRecord,
  SubtaskStatus,
  TaskAttachment,
  TaskGitResources,
  TaskMessage,
  TaskRecord,
  TaskStatus,
  TurnTerminalStatus,
  WorkerProfile,
  WorkerStatus,
} from './types.js';

export { HUB_ROOT };
export const DATA_DIR = resolveRuntimeDir('data');
export const WORKTREES_DIR = resolveRuntimeDir('worktrees');
export const DB_PATH = path.join(DATA_DIR, 'agent-hub.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
if (process.env.AGENT_HUB_WORKTREES_DIR || !process.env.AGENT_HUB_DATA_DIR) {
  fs.mkdirSync(WORKTREES_DIR, { recursive: true });
}

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repos (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  verify_command TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  engine TEXT NOT NULL,
  command_path TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  permission TEXT NOT NULL DEFAULT 'workspace-write',
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  extra_args TEXT NOT NULL DEFAULT '[]',
  env_vars TEXT NOT NULL DEFAULT '{}',
  system_prompt TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'AVAILABLE',
  last_error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  title TEXT NOT NULL,
  requirement TEXT NOT NULL,
  architect_driver TEXT NOT NULL DEFAULT 'antigravity',
  status TEXT NOT NULL DEFAULT 'NEW',
  proposal_markdown TEXT NOT NULL DEFAULT '',
  proposal_version INTEGER NOT NULL DEFAULT 0,
  approval_comment TEXT NOT NULL DEFAULT '',
  integration_branch TEXT,
  merge_commit TEXT,
  conflict_info TEXT,
  summary_report TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (repo_id) REFERENCES repos(id)
);

CREATE TABLE IF NOT EXISTS task_siyuan (
  task_id TEXT NOT NULL PRIMARY KEY,
  base_url TEXT NOT NULL,
  notebook_id TEXT NOT NULL,
  doc_id TEXT,
  pending_create TEXT,
  pending_replacement TEXT,
  last_pushed_digest TEXT,
  last_pushed_input_digest TEXT,
  pulled_path TEXT,
  pulled_markdown TEXT,
  pulled_at TEXT,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_siyuan_doc ON task_siyuan (base_url, doc_id)
  WHERE doc_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS subtasks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  wave INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  owned_paths TEXT NOT NULL DEFAULT '[]',
  worktree_path TEXT,
  branch_name TEXT,
  session_id TEXT,
  reassigned_from TEXT,
  reassigned_at TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 2,
  last_output TEXT NOT NULL DEFAULT '',
  diff_text TEXT NOT NULL DEFAULT '',
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_attachments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_attachments_task_id ON task_attachments (task_id, created_at);

CREATE TABLE IF NOT EXISTS run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  subtask_id TEXT,
  worker_id TEXT,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_logs_task_subtask_id ON run_logs (task_id, subtask_id, id);

CREATE TABLE IF NOT EXISTS task_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  subtask_id TEXT,
  worker_id TEXT,
  mode TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_messages_task_id ON task_messages (task_id, id);

CREATE TABLE IF NOT EXISTS chat_sessions (
  task_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, worker_id),
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
`);

export function writeTransaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  }
}

/** 旧编排器有时已开启事务，读改写应沿用该事务的快照。 */
function updateInTransaction<T>(operation: () => T): T {
  return db.isTransaction ? operation() : writeTransaction(db, operation);
}

export function migrateSupervisorStore(database = db): void {
  writeTransaction(database, () => {
    addMissingColumns(database, 'task_messages', {
      request_id: 'TEXT',
      turn_id: 'TEXT',
      delivery_mode: 'TEXT',
      delivery_status: 'TEXT',
      delivery_version: 'INTEGER',
    });

    database.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_messages_request ON task_messages (task_id, request_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_messages_turn ON task_messages (task_id, turn_id, role);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_messages_task_pair ON task_messages (task_id, id);
      CREATE INDEX IF NOT EXISTS idx_task_messages_delivery ON task_messages (task_id, role, delivery_status, id);

      CREATE TABLE IF NOT EXISTS chat_attachments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER,
        file_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        message_id INTEGER,
        position INTEGER,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (task_id, message_id) REFERENCES task_messages(task_id, id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_chat_attachments_message ON chat_attachments (task_id, message_id, position);
      CREATE INDEX IF NOT EXISTS idx_chat_attachments_expiry ON chat_attachments (message_id, created_at);

      CREATE TABLE IF NOT EXISTS supervisor_cli_sessions (
        task_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        subtask_id TEXT,
        session_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (subtask_id) REFERENCES subtasks(id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_supervisor_cli_scope
        ON supervisor_cli_sessions (task_id, worker_id, COALESCE(subtask_id, ''));
      CREATE INDEX IF NOT EXISTS idx_supervisor_cli_subtask ON supervisor_cli_sessions (subtask_id);
    `);
  });
}

migrateSupervisorStore();

function addMissingColumns(database: DatabaseSync, table: string, definitions: Record<string, string>): Set<string> {
  const existing = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
  for (const [name, type] of Object.entries(definitions)) {
    if (!existing.has(name)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  return existing;
}

writeTransaction(db, () => {
  addMissingColumns(db, 'task_siyuan', { last_pushed_input_digest: 'TEXT', pending_replacement: 'TEXT' });
});

/** 完整对象名可以由 SHA-1 或 SHA-256 仓库产生。 */
function gitObjectColumn(name: string): string {
  return `TEXT CHECK (${name} IS NULL OR (
    typeof(${name}) = 'text' AND length(${name}) IN (40, 64)
    AND length(${name}) = length(CAST(${name} AS BLOB)) AND ${name} NOT GLOB '*[^0-9a-fA-F]*'
  ))`;
}

export function migrateProposalStore(database = db): void {
  writeTransaction(database, () => {
    const taskColumns = addMissingColumns(database, 'tasks', {
      conflict_info: 'TEXT',
      approved_proposal_version: 'INTEGER',
      execution_run_id: 'TEXT',
      approval_snapshot: 'TEXT',
    });
    const subtaskColumns = addMissingColumns(database, 'subtasks', {
      reassigned_from: 'TEXT',
      reassigned_at: 'TEXT',
      proposal_version: 'INTEGER',
      execution_id: 'TEXT',
      base_sha: gitObjectColumn('base_sha'),
      reviewed_sha: gitObjectColumn('reviewed_sha'),
      delivery_kind: 'TEXT',
      required_paths: 'TEXT',
      acceptance: 'TEXT',
      verdict: 'TEXT',
      checked_tree: gitObjectColumn('checked_tree'),
      review_summary: 'TEXT',
    });
    database.exec(`
      CREATE TABLE IF NOT EXISTS task_id_sequence (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        high_water INTEGER NOT NULL CHECK (typeof(high_water) = 'integer' AND high_water >= 0)
      );
      CREATE TABLE IF NOT EXISTS delivery_evidence (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL, subtask_id TEXT, execution_id TEXT, stage TEXT NOT NULL,
        evidence TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_delivery_run ON delivery_evidence(task_id, run_id, id);
      CREATE TABLE IF NOT EXISTS subtask_scope_rejections (
        subtask_id TEXT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
        execution_id TEXT NOT NULL,
        tree_sha TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        paths TEXT NOT NULL,
        PRIMARY KEY (subtask_id, execution_id, tree_sha)
      );
      INSERT INTO task_id_sequence (singleton, high_water) VALUES (1, (
        SELECT COALESCE(MAX(CASE WHEN id GLOB 'T-[0-9]*' AND substr(id, 3) NOT GLOB '*[^0-9]*'
          THEN CAST(substr(id, 3) AS INTEGER) END), 0) FROM tasks
      )) ON CONFLICT(singleton) DO UPDATE SET high_water = MAX(high_water, excluded.high_water);
    `);

    // 仅首次升级旧契约时处理在途记录。新轮次刚批准时也可能尚未签出基线。
    if (taskColumns.has('approved_proposal_version') && taskColumns.has('execution_run_id') &&
        ['proposal_version', 'execution_id', 'base_sha', 'reviewed_sha'].every((column) => subtaskColumns.has(column))) return;
    const sceneOwners = new Set(database.prepare(`
      SELECT DISTINCT task_id FROM subtasks WHERE COALESCE(worktree_path, branch_name, session_id) IS NOT NULL
    `).all().map((row) => row.task_id));
    const awaitingProof = new Set(['PENDING_APPROVAL', 'RUNNING', 'VERIFYING', 'PAUSED', 'PAUSED_QUOTA', 'PAUSED_ATTENTION', 'FAILED']);
    const legacyTasks = database.prepare('SELECT id, status, integration_branch, merge_commit, conflict_info FROM tasks').all();
    const pausedIds = legacyTasks.filter((row) => {
      const hasScene = row.integration_branch || row.merge_commit || row.conflict_info || sceneOwners.has(row.id);
      return row.status !== 'DONE' && (awaitingProof.has(String(row.status)) || hasScene);
    }).map((row) => row.id);
    if (pausedIds.length) {
      database.prepare(`
        UPDATE tasks SET status = ?, updated_at = ?, summary_report =
          CASE WHEN length(summary_report) > 0 THEN summary_report || char(10) ELSE '' END || ?
        WHERE id IN (SELECT value FROM json_each(?))
      `).run('PAUSED_ATTENTION', nowIso(), '旧记录缺少可核实的方案版本或执行基线，请重新发布完整方案并审批。', JSON.stringify(pausedIds));
    }
  });
}

migrateProposalStore();

export function migrateRepoAndTaskBranchStore(database = db): void {
  writeTransaction(database, () => {
    addMissingColumns(database, 'tasks', { target_branch: 'TEXT' });
  });
}

migrateRepoAndTaskBranchStore();

export function migrateCliModelStore(database = db): void {
  writeTransaction(database, () => {
    const defaultText = "TEXT NOT NULL DEFAULT ''";
    addMissingColumns(database, 'workers', { reasoning_effort: defaultText });
    addMissingColumns(database, 'subtasks', { model: defaultText, reasoning_effort: defaultText });
    addMissingColumns(database, 'task_messages', { model: 'TEXT', reasoning_effort: 'TEXT' });
    database.exec(`
      CREATE TABLE IF NOT EXISTS cli_usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        engine TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        task_id TEXT,
        subtask_id TEXT,
        source TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        exit_code INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cli_usage_engine_created ON cli_usage_records (engine, created_at);
      CREATE INDEX IF NOT EXISTS idx_cli_usage_worker_created ON cli_usage_records (worker_id, created_at);
    `);
  });
}

migrateCliModelStore();

export function migrateStandaloneChatStore(database = db): void {
  writeTransaction(database, () => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS standalone_chat_sessions (
        page_id INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        worker_id TEXT NOT NULL,
        native_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS standalone_chat_turns (
        page_id INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        message TEXT NOT NULL,
        model TEXT,
        reasoning_effort TEXT,
        kimi_local_trust_confirmed INTEGER,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
        final_text TEXT,
        public_error TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        output_bytes INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        CHECK ((finished_at IS NULL) = (status IN ('queued', 'running'))),
        UNIQUE (session_id, id),
        UNIQUE (session_id, request_id),
        FOREIGN KEY (session_id) REFERENCES standalone_chat_sessions(id) ON DELETE CASCADE
      );
      DROP INDEX IF EXISTS idx_standalone_chat_active;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_standalone_chat_running
        ON standalone_chat_turns (session_id) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_standalone_chat_turn_page
        ON standalone_chat_turns (session_id, page_id);

      CREATE TABLE IF NOT EXISTS standalone_chat_events (
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq > 0),
        kind TEXT NOT NULL CHECK (kind IN ('state', 'assistantDelta', 'progress', 'diagnostic', 'done')),
        data TEXT NOT NULL,
        PRIMARY KEY (session_id, turn_id, seq),
        FOREIGN KEY (session_id, turn_id) REFERENCES standalone_chat_turns(session_id, id) ON DELETE CASCADE
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS standalone_chat_steers (
        page_id INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('sending', 'accepted', 'rejected', 'unknown')),
        public_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (session_id, request_id),
        FOREIGN KEY (session_id, turn_id) REFERENCES standalone_chat_turns(session_id, id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_standalone_chat_steers_turn
        ON standalone_chat_steers (session_id, turn_id, page_id);

      CREATE TABLE IF NOT EXISTS standalone_chat_attachments (
        id TEXT NOT NULL PRIMARY KEY,
        session_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER CHECK (size >= 0),
        turn_id TEXT,
        position INTEGER,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES standalone_chat_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (session_id, turn_id) REFERENCES standalone_chat_turns(session_id, id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_standalone_chat_attachment_turn
        ON standalone_chat_attachments (session_id, turn_id, position);
      CREATE INDEX IF NOT EXISTS idx_standalone_chat_draft_expiry
        ON standalone_chat_attachments (created_at) WHERE turn_id IS NULL;
    `);
    addMissingColumns(database, 'standalone_chat_attachments', { steer_id: 'TEXT' });
    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_standalone_chat_attachment_steer
        ON standalone_chat_attachments (session_id, steer_id, position) WHERE steer_id IS NOT NULL
    `);
  });
}

migrateStandaloneChatStore();

export function nowIso(): string {
  return new Date().toISOString();
}

export function seedDefaults(): void {
  const now = nowIso();
  const repoCount = (db.prepare('SELECT COUNT(1) AS c FROM repos').get() as { c: number }).c;
  if (repoCount === 0) {
    db.prepare(
      `INSERT INTO repos (id, name, path, default_branch, verify_command, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'repo-agent-hub',
      'agent-hub',
      HUB_ROOT,
      'main',
      'npm run build',
      now
    );
  }

  const workerCount = (db.prepare('SELECT COUNT(1) AS c FROM workers').get() as { c: number }).c;
  if (workerCount === 0) {
    db.prepare(
      `INSERT INTO workers (
        id, name, engine, command_path, model, permission, max_concurrency,
        extra_args, env_vars, system_prompt, status, last_error, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    ).run(
      'agy-coder',
      'Antigravity CLI (agy)',
      'agy',
      'agy',
      '',
      'workspace-write',
      1,
      '[]',
      '{}',
      '你是 Antigravity 架构与全栈开发代理。',
      'DISABLED',
      now
    );
  }
}

seedDefaults();

function mapRepo(row: Record<string, unknown>): RepoRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    path: String(row.path),
    defaultBranch: String(row.default_branch),
    verifyCommand: String(row.verify_command ?? ''),
    createdAt: String(row.created_at),
  };
}

function mapWorker(row: Record<string, unknown>): WorkerProfile {
  return {
    id: String(row.id),
    name: String(row.name),
    engine: row.engine as WorkerProfile['engine'],
    commandPath: String(row.command_path ?? ''),
    model: String(row.model ?? ''),
    reasoningEffort: isReasoningEffort(row.reasoning_effort) ? row.reasoning_effort : '',
    permission: row.permission as WorkerProfile['permission'],
    maxConcurrency: Number(row.max_concurrency ?? 1),
    extraArgs: JSON.parse(String(row.extra_args ?? '[]')),
    envVars: JSON.parse(String(row.env_vars ?? '{}')),
    systemPrompt: String(row.system_prompt ?? ''),
    status: row.status as WorkerStatus,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: String(row.created_at),
  };
}

const taskReadSql = `
  SELECT tasks.*, task_siyuan.notebook_id AS siyuan_notebook_id, task_siyuan.base_url AS siyuan_base_url
  FROM tasks
  LEFT JOIN task_siyuan ON task_siyuan.task_id = tasks.id
`;

function mapTask(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    repoId: String(row.repo_id),
    targetBranch: row.target_branch == null ? null : String(row.target_branch),
    title: String(row.title),
    requirement: String(row.requirement),
    architectDriver: String(row.architect_driver ?? 'antigravity'),
    status: row.status as TaskStatus,
    proposalMarkdown: String(row.proposal_markdown ?? ''),
    proposalVersion: Number(row.proposal_version ?? 0),
    approvalSnapshot: row.approval_snapshot ? JSON.parse(String(row.approval_snapshot)) : null,
    approvedProposalVersion: row.approved_proposal_version == null ? null : Number(row.approved_proposal_version),
    executionRunId: row.execution_run_id == null ? null : String(row.execution_run_id),
    approvalComment: String(row.approval_comment ?? ''),
    integrationBranch: row.integration_branch ? String(row.integration_branch) : null,
    mergeCommit: row.merge_commit ? String(row.merge_commit) : null,
    conflictInfo: row.conflict_info == null ? null : JSON.parse(String(row.conflict_info)),
    summaryReport: String(row.summary_report ?? ''),
    siyuanNotebookId: row.siyuan_notebook_id == null ? null : String(row.siyuan_notebook_id),
    siyuanBaseUrl: row.siyuan_base_url == null ? null : String(row.siyuan_base_url),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const siyuanBindingColumns = 'base_url, notebook_id, doc_id, pending_create, pending_replacement, ' +
  'last_pushed_digest, last_pushed_input_digest';

function mapSiyuanBinding(row: Record<string, unknown>): SiyuanTaskBinding {
  return {
    baseUrl: String(row.base_url),
    notebookId: String(row.notebook_id),
    docId: row.doc_id === null ? null : String(row.doc_id),
    pendingCreate: row.pending_create === null ? null : JSON.parse(String(row.pending_create)),
    ...(row.pending_replacement == null ? {} : { pendingReplacement: JSON.parse(String(row.pending_replacement)) }),
    lastPushedDigest: row.last_pushed_digest === null ? null : String(row.last_pushed_digest),
    lastPushedInputDigest: row.last_pushed_input_digest == null ? null : String(row.last_pushed_input_digest),
  };
}

function normalizeSiyuanGroup(group: SiyuanTaskGroup): SiyuanTaskGroup {
  const url = URL.parse(group.baseUrl.trim());
  if (!url || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('思源地址必须是无账号、查询参数或片段的 HTTP 或 HTTPS 地址');
  }
  const notebookId = group.notebookId.trim();
  if (!notebookId) {
    throw new Error('思源笔记本 ID 不能为空');
  }
  return { baseUrl: url.origin + url.pathname.replace(/\/+$/, ''), notebookId };
}

function writeSiyuanBinding(
  taskId: string,
  binding: SiyuanTaskBinding,
  allowMove: boolean
): SiyuanTaskBinding {
  const { baseUrl, notebookId } = normalizeSiyuanGroup(binding);
  const sameGroup = 'task_siyuan.base_url = excluded.base_url AND task_siyuan.notebook_id = excluded.notebook_id';
  const sameDoc = 'task_siyuan.base_url = excluded.base_url AND task_siyuan.doc_id = excluded.doc_id';
  const row = db.prepare(`
    INSERT INTO task_siyuan (task_id, ${siyuanBindingColumns})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (task_id) DO UPDATE SET
      base_url = excluded.base_url,
      notebook_id = excluded.notebook_id,
      doc_id = excluded.doc_id,
      pending_create = excluded.pending_create,
      pending_replacement = excluded.pending_replacement,
      last_pushed_digest = excluded.last_pushed_digest,
      last_pushed_input_digest = excluded.last_pushed_input_digest,
      pulled_path = CASE WHEN ${sameDoc} THEN task_siyuan.pulled_path END,
      pulled_markdown = CASE WHEN ${sameDoc} THEN task_siyuan.pulled_markdown END,
      pulled_at = CASE WHEN ${sameDoc} THEN task_siyuan.pulled_at END
    ${allowMove ? '' : `WHERE ${sameGroup}`}
    RETURNING ${siyuanBindingColumns}
  `).get(
    taskId,
    baseUrl,
    notebookId,
    binding.docId?.trim() || null,
    binding.pendingCreate === null ? null : JSON.stringify(binding.pendingCreate),
    binding.pendingReplacement == null ? null : JSON.stringify(binding.pendingReplacement),
    binding.lastPushedDigest,
    binding.lastPushedInputDigest ?? null
  );
  if (!row) {
    throw new Error('任务的思源分组已变更，请重新读取关联后再操作');
  }
  return mapSiyuanBinding(row);
}

function mapSubtask(row: Record<string, unknown>): SubtaskRecord {
  const ownedPaths: string[] = JSON.parse(String(row.owned_paths ?? '[]'));
  return {
    kind: (row.delivery_kind as SubtaskRecord['kind']) ?? (ownedPaths.length ? 'implement' : 'review'),
    requiredPaths: JSON.parse(String(row.required_paths ?? '[]')),
    acceptance: String(row.acceptance ?? ''),
    verdict: (row.verdict ?? null) as SubtaskRecord['verdict'],
    checkedTree: row.checked_tree == null ? null : String(row.checked_tree),
    reviewSummary: String(row.review_summary ?? ''),
    id: String(row.id),
    taskId: String(row.task_id),
    proposalVersion: row.proposal_version == null ? null : Number(row.proposal_version),
    executionId: row.execution_id == null ? null : String(row.execution_id),
    baseSha: row.base_sha == null ? null : String(row.base_sha),
    reviewedSha: row.reviewed_sha == null ? null : String(row.reviewed_sha),
    wave: Number(row.wave ?? 1),
    title: String(row.title),
    prompt: String(row.prompt),
    workerId: String(row.worker_id),
    model: String(row.model ?? ''),
    reasoningEffort: isReasoningEffort(row.reasoning_effort) ? row.reasoning_effort : '',
    ownedPaths,
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    sessionId: row.session_id ? String(row.session_id) : null,
    reassignedFrom: row.reassigned_from == null ? null : String(row.reassigned_from),
    reassignedAt: row.reassigned_at == null ? null : String(row.reassigned_at),
    status: row.status as SubtaskStatus,
    retryCount: Number(row.retry_count ?? 0),
    maxRetries: Number(row.max_retries ?? 2),
    lastOutput: String(row.last_output ?? ''),
    diffText: String(row.diff_text ?? ''),
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRunLog(row: Record<string, unknown>): RunLogEntry {
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    subtaskId: row.subtask_id ? String(row.subtask_id) : null,
    workerId: row.worker_id ? String(row.worker_id) : null,
    level: row.level as RunLogEntry['level'],
    message: String(row.message),
    createdAt: String(row.created_at),
  };
}

function mapAttachment(row: Record<string, unknown>): TaskAttachment {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    size: Number(row.size),
    filePath: String(row.file_path),
    createdAt: String(row.created_at),
  };
}

export class SupervisorStoreError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

export class ProposalStoreError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

export class RepoStoreError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

function requireTask(id: string): TaskRecord {
  const task = store.getTask(id);
  if (!task) throw new ProposalStoreError('找不到任务', 404);
  return task;
}

function checkExpectation(task: TaskRecord, expected: ProposalExpectation): void {
  if (task.proposalVersion !== expected?.expectedVersion || task.status !== expected?.expectedStatus) {
    throw new ProposalStoreError('方案版本或任务状态已变更，请刷新后重试', 409);
  }
}

function requirePendingTask(taskId: string, expectedVersion: number): TaskRecord {
  const task = requireTask(taskId);
  checkExpectation(task, { expectedVersion, expectedStatus: 'PENDING_APPROVAL' });
  return task;
}

export function assertAttachmentEditable(id: string): void {
  const task = requireTask(id);
  if (task.approvedProposalVersion !== null || task.status === 'PENDING_APPROVAL' || task.status === 'PLANNING') {
    throw new ProposalStoreError('本版需求附件已锁定，请先重置方案再变更资料', 409);
  }
}

function requireEditableTask(task: TaskRecord, allowPlanning: boolean): void {
  if (task.status === 'RUNNING' || task.status === 'VERIFYING' || (!allowPlanning && task.status === 'PLANNING')) {
    throw new ProposalStoreError('任务正在执行或规划，当前操作不可用', 409);
  }
}

function gitResources(task: TaskRecord): TaskGitResources {
  return { task, subtasks: store.listSubtasks(task.id) };
}

function currentProposal(task: TaskRecord): TaskGitResources {
  const plan = gitResources(task);
  if (!task.proposalMarkdown.trim() || task.proposalVersion < 1 || !plan.subtasks.length ||
      plan.subtasks.some((item) => item.proposalVersion !== task.proposalVersion)) {
    throw new ProposalStoreError('方案缺少有效正文或同版子任务清单，请重新发布', 409);
  }
  return plan;
}

function pendingProposal(id: string, expectedVersion: number): TaskGitResources {
  const plan = currentProposal(requirePendingTask(id, expectedVersion));
  if (plan.task.executionRunId || plan.task.approvedProposalVersion !== null || plan.task.integrationBranch ||
      plan.task.mergeCommit || plan.task.conflictInfo ||
      plan.subtasks.some((item) => item.status !== 'PENDING' || item.executionId || item.baseSha ||
        item.reviewedSha || item.worktreePath || item.branchName || item.sessionId)) {
    throw new ProposalStoreError('待审清单含有旧执行现场，请重新发布方案', 409);
  }
  return plan;
}

/** 在调用方持有的事务内核对完整清单、批准版本及执行轮次。 */
function requireExecutionPlan(taskId: string, expectedVersion: number, executionRunId: string): TaskGitResources {
  const task = requireTask(taskId);
  if (task.proposalVersion !== expectedVersion || task.approvedProposalVersion !== expectedVersion ||
      !task.executionRunId || task.executionRunId !== executionRunId) {
    throw new ProposalStoreError('执行轮次或已批准方案已变更，请重新读取任务', 409);
  }
  const plan = currentProposal(task);
  if (plan.subtasks.some((item) => !item.executionId || (item.status === 'DONE' && (!item.baseSha || !item.reviewedSha)))) {
    throw new ProposalStoreError('子任务缺少可核实的执行现场或审查记录，请重新发布方案', 409);
  }
  return plan;
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

type ModelConfigPatch = Pick<ProposalSubtaskInput, 'model' | 'reasoningEffort'>;

function validateModelConfig(config: ModelConfigPatch): void {
  if (config.model !== undefined && !isCliModel(config.model)) {
    throw new ProposalStoreError('模型必须是无控制字符的单行文本', 400);
  }
  if (config.reasoningEffort !== undefined && !isReasoningEffort(config.reasoningEffort)) {
    throw new ProposalStoreError('推理强度无效', 400);
  }
}

function isRepoRelative(value: unknown): boolean {
  if (!hasText(value) || value.includes('\0')) return false;
  const relative = value.trim().replaceAll('\\', '/');
  return !relative.startsWith('/') && !/^[a-z][a-z\d+.-]*:/i.test(relative) &&
    !relative.split('/').includes('..');
}

function validateSubtasks(subtasks: readonly ProposalSubtaskInput[]): void {
  if (!Array.isArray(subtasks) || !subtasks.length) {
    throw new ProposalStoreError('请提供非空的子任务清单', 400);
  }
  const workerPermissions = new Map(
    (db.prepare('SELECT id, permission FROM workers').all() as Array<{ id: string; permission: string }>)
      .map((row) => [row.id, row.permission])
  );
  for (const [index, item] of subtasks.entries()) {
    const prefix = `第 ${index + 1} 个子任务`;
    if (!item || !hasText(item.title) || !hasText(item.prompt)) {
      throw new ProposalStoreError(`${prefix}的标题和提示不能为空`, 400);
    }
    if (!hasText(item.workerId) || !workerPermissions.has(item.workerId)) {
      throw new ProposalStoreError(`${prefix}的工人不存在`, 400);
    }
    validateModelConfig(item);
    if (item.wave !== undefined && (!Number.isSafeInteger(item.wave) || item.wave < 1)) {
      throw new ProposalStoreError(`${prefix}的波次必须是正整数`, 400);
    }
    if (item.maxRetries !== undefined && (!Number.isSafeInteger(item.maxRetries) || item.maxRetries < 0)) {
      throw new ProposalStoreError(`${prefix}的最大重试次数必须是非负整数`, 400);
    }
    if (item.ownedPaths !== undefined &&
        (!Array.isArray(item.ownedPaths) || Array.from(item.ownedPaths).some((p) => !isRepoRelative(p)))) {
      throw new ProposalStoreError(`${prefix}的文件范围必须是仓库内的相对路径清单`, 400);
    }
    const kind = kindOf(item);
    if (!['implement', 'review', 'verify'].includes(kind) ||
        (kind === 'implement') !== Boolean(item.ownedPaths?.length)) {
      throw new ProposalStoreError(prefix + '的开发任务需要明确写入范围，审查和验证任务必须只读', 400);
    }
    if (item.acceptance !== undefined && !hasText(item.acceptance)) {
      throw new ProposalStoreError(prefix + '的验收条件不能为空', 400);
    }
    if (item.requiredPaths !== undefined && (!Array.isArray(item.requiredPaths) ||
        Array.from(item.requiredPaths).some((value) => {
          if (typeof value !== 'string' || !isRepoRelative(value) || value.includes('*')) return true;
          const file = value.replaceAll('\\', '/');
          return !item.ownedPaths?.some((entry: string) => {
            const scope = entry.replaceAll('\\', '/').replace(/\/\*{0,2}$/, '');
            return file === scope || file.startsWith(scope + '/');
          });
        }))) {
      throw new ProposalStoreError(prefix + '的必改文件必须是授权范围内的具体路径', 400);
    }
    if (item.ownedPaths && item.ownedPaths.length > 0 && workerPermissions.get(item.workerId) === 'read-only') {
      throw new ProposalStoreError(`${prefix}包含待修改的文件范围，不能指派给只读工人 (${item.workerId})`, 400);
    }
  }
}

const clearExecutionSql = `
  approved_proposal_version = NULL, execution_run_id = NULL, integration_branch = NULL,
  merge_commit = NULL, conflict_info = NULL, summary_report = ''`;

function nextProposalVersion(task: TaskRecord): number {
  const version = task.proposalVersion + 1;
  if (!Number.isSafeInteger(version)) throw new ProposalStoreError('方案版本已超出可分配范围', 409);
  return version;
}

/** 在写事务内完整校验输入，再替换清单，并保留旧现场供提交后清理。 */
function replaceProposalRows(
  task: TaskRecord, markdown: string, subtasks: readonly ProposalSubtaskInput[], status: TaskStatus, snapshot?: ApprovalSnapshot
): TaskGitResources & { previous: TaskGitResources } {
  requireEditableTask(task, true);
  validateSubtasks(subtasks);
  const repo = store.getRepo(task.repoId);
  if (!repo) throw new ProposalStoreError('方案所属仓库不存在', 409);
  const fresh = inputSnapshot(task, repo, store.listAttachments(task.id));
  if (snapshot && (snapshot.inputDigest !== fresh.inputDigest || snapshot.verifyCommand !== fresh.verifyCommand)) {
    throw new ProposalStoreError('规划期间需求附件或验收配置已变更，请重新规划', 409);
  }
  const approvedInput = { ...(snapshot ?? fresh), overlaps: overlappingScopes(subtasks) };
  const previous = gitResources(task);
  const version = nextProposalVersion(task);
  const now = nowIso();
  db.prepare('DELETE FROM subtasks WHERE task_id = ?').run(task.id);
  const manifest = JSON.stringify(subtasks.map((item) => ({ ...item, kind: kindOf(item) })),
    ['title', 'prompt', 'workerId', 'ownedPaths', 'wave', 'maxRetries', 'model', 'reasoningEffort',
      'kind', 'requiredPaths', 'acceptance']);
  db.prepare(`
    INSERT INTO subtasks (id, task_id, proposal_version, wave, title, prompt, worker_id, owned_paths,
      max_retries, model, reasoning_effort, delivery_kind, required_paths, acceptance, created_at, updated_at)
    SELECT ? || '-S' || (item.key + 1), ?, ?, COALESCE(item.value ->> 'wave', 1),
      item.value ->> 'title', item.value ->> 'prompt', item.value ->> 'workerId',
      COALESCE(item.value -> 'ownedPaths', '[]'), COALESCE(item.value ->> 'maxRetries', 2),
      TRIM(COALESCE(item.value ->> 'model', '')), COALESCE(item.value ->> 'reasoningEffort', ''),
      item.value ->> 'kind', item.value -> 'requiredPaths', item.value ->> 'acceptance', ?, ?
    FROM json_each(?) AS item
  `).run(task.id, task.id, version, now, now, manifest);
  db.prepare(`UPDATE tasks SET status = ?, proposal_markdown = ?, proposal_version = ?, approval_comment = '',
    ${clearExecutionSql}, approval_snapshot = ?, updated_at = ? WHERE id = ?`).run(status, markdown, version, JSON.stringify(approvedInput), now, task.id);
  return { ...gitResources(requireTask(task.id)), previous };
}

const activeChatUploads = new Map<string, { taskId: string; controller: AbortController }>();

function requireChatTask(taskId: string, subtaskId: string | null = null): void {
  if (!db.prepare('SELECT id FROM tasks WHERE id = ?').get(taskId)) {
    throw new SupervisorStoreError('找不到任务', 404);
  }
  if (subtaskId !== null && !db.prepare('SELECT id FROM subtasks WHERE id = ? AND task_id = ?').get(subtaskId, taskId)) {
    throw new SupervisorStoreError('当前任务下找不到该子任务', 404);
  }
}

function deleteChatFiles<T>(
  operation: () => { value: T; files: Array<{ file_path: string }> },
  onCommit?: () => void,
): T {
  const staged: Array<{ source: string; target: string }> = [];
  let value: T;
  try {
    value = writeTransaction(db, () => {
      const result = operation();
      // 先移走文件，数据库回滚时可恢复；持有写锁期间，草稿不能被消息绑定。
      for (const { file_path: source } of result.files) {
        const target = `${source}.deleting`;
        try {
          fs.renameSync(source, target);
          staged.push({ source, target });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      return result.value;
    });
  } catch (error) {
    for (const { source, target } of staged.reverse()) fs.renameSync(target, source);
    throw error;
  }
  onCommit?.();
  for (const { target } of staged) fs.rmSync(target, { force: true });
  return value;
}

const selectMessage = `
  SELECT m.*, (
    SELECT json_group_array(json_object(
      'id', a.id, 'taskId', a.task_id, 'filename', a.filename,
      'mimeType', a.mime_type, 'size', a.size, 'createdAt', a.created_at
    ) ORDER BY a.position)
    FROM chat_attachments a WHERE a.task_id = m.task_id AND a.message_id = m.id
  ) AS attachment_metadata
  FROM task_messages m
`;

function mapMessage(row: Record<string, unknown>): TaskMessage {
  const message: TaskMessage = {
    id: Number(row.id),
    taskId: String(row.task_id),
    subtaskId: row.subtask_id === null ? null : String(row.subtask_id),
    workerId: row.worker_id === null ? null : String(row.worker_id),
    mode: row.mode as TaskMessage['mode'],
    role: row.role as TaskMessage['role'],
    content: String(row.content),
    createdAt: String(row.created_at),
  };
  if (row.model != null) message.model = String(row.model);
  if (row.reasoning_effort != null) message.reasoningEffort = isReasoningEffort(row.reasoning_effort) ? row.reasoning_effort : '';
  if (row.request_id !== null) message.requestId = String(row.request_id);
  if (row.turn_id !== null) {
    message.turnId = String(row.turn_id);
    message.deliveryMode = row.delivery_mode as TaskMessage['deliveryMode'];
    message.deliveryStatus = row.delivery_status as TaskMessage['deliveryStatus'];
    message.deliveryVersion = Number(row.delivery_version);
    message.attachments = JSON.parse(String(row.attachment_metadata)) as ChatAttachmentMetadata[];
  }
  return message;
}

function getStoredTurn(taskId: string, turnId: string): StoredTurn | null {
  const messages = db.prepare(`${selectMessage} WHERE m.task_id = ? AND m.turn_id = ?`).all(taskId, turnId).map(mapMessage);
  const userMessage = messages.find(({ role }) => role === 'user');
  const assistantMessage = messages.find(({ role }) => role === 'assistant') ?? null;
  return userMessage ? { userMessage, assistantMessage } : null;
}

interface SubtaskExecutionExpectation {
  expectedVersion: number;
  executionRunId: string;
  executionId: string;
}

function requireSubtaskExecution(id: string, expected: SubtaskExecutionExpectation) {
  const owner = db.prepare('SELECT task_id FROM subtasks WHERE id = ?').get(id);
  if (!owner) throw new ProposalStoreError('子任务不存在', 404);
  if (!expected) throw new ProposalStoreError('缺少方案版本、执行轮次和子任务现场标识', 409);
  const plan = requireExecutionPlan(String(owner.task_id), expected.expectedVersion, expected.executionRunId);
  const subtask = plan.subtasks.find((row) => row.id === id);
  if (!subtask || subtask.executionId !== expected.executionId) {
    throw new ProposalStoreError('子任务执行现场已变更', 409);
  }
  return { plan, subtask };
}

function fullCommitSha(value: string): string {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) {
    throw new ProposalStoreError('必须提供完整的 Git 提交 SHA', 400);
  }
  return value.toLowerCase();
}

function emptyUsageStats(): CliLocalUsageStats {
  return {
    totalRuns: 0, totalInputTokens: 0, totalCachedInputTokens: 0, totalOutputTokens: 0,
    lastUsedAt: null, byModel: [],
  };
}

function countTokens(value?: number): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Token 数量必须是非负整数');
  return value;
}

export const store = {
  recordCliUsage(input: CliUsageRecordInput): CliUsageRecord {
    validateModelConfig(input);
    const record = {
      engine: input.engine, workerId: input.workerId, source: input.source,
      taskId: input.taskId ?? null, subtaskId: input.subtaskId ?? null,
      model: input.model?.trim() ?? '', reasoningEffort: input.reasoningEffort ?? '',
      inputTokens: countTokens(input.inputTokens), cachedInputTokens: countTokens(input.cachedInputTokens),
      outputTokens: countTokens(input.outputTokens), exitCode: input.exitCode ?? 0, createdAt: nowIso(),
    };
    const result = db.prepare(`
      INSERT INTO cli_usage_records (engine, worker_id, task_id, subtask_id, source, model,
        reasoning_effort, input_tokens, cached_input_tokens, output_tokens, exit_code, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.engine, record.workerId, record.taskId, record.subtaskId, record.source, record.model,
      record.reasoningEffort, record.inputTokens, record.cachedInputTokens, record.outputTokens, record.exitCode, record.createdAt);
    return { ...record, id: Number(result.lastInsertRowid) };
  },

  getLocalUsageStatsByEngine(): Record<EngineType, CliLocalUsageStats> {
    const result = { codex: emptyUsageStats(), kimi: emptyUsageStats(), agy: emptyUsageStats(), custom: emptyUsageStats() };
    const rows = db.prepare(`
      SELECT engine, COALESCE(NULLIF(model, ''), 'default') AS model_name, COUNT(*) AS runs,
        SUM(input_tokens) AS inputs, SUM(cached_input_tokens) AS cached, SUM(output_tokens) AS outputs,
        MAX(created_at) AS last_used_at
      FROM cli_usage_records GROUP BY engine, model_name ORDER BY runs DESC, (SUM(input_tokens) + SUM(output_tokens)) DESC, model_name
    `).all();
    for (const row of rows) {
      if (!Object.hasOwn(result, String(row.engine))) continue;
      const stats = result[row.engine as EngineType];
      const model = {
        model: String(row.model_name), runs: Number(row.runs), inputTokens: Number(row.inputs),
        cachedInputTokens: Number(row.cached), outputTokens: Number(row.outputs),
      };
      stats.byModel.push(model);
      stats.totalRuns += model.runs;
      stats.totalInputTokens += model.inputTokens;
      stats.totalCachedInputTokens += model.cachedInputTokens;
      stats.totalOutputTokens += model.outputTokens;
      const lastUsedAt = String(row.last_used_at);
      if (!stats.lastUsedAt || lastUsedAt > stats.lastUsedAt) stats.lastUsedAt = lastUsedAt;
    }
    return result;
  },

  getSetting(key: string): string | null {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  },

  setSetting(key: string, value: string): void {
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'
    ).run(key, value);
  },

  setSettings(settings: Settings): void {
    db.exec('BEGIN');
    try {
      for (const [key, value] of Object.entries(settings)) {
        this.setSetting(key, value);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  },

  getAllSettings(): Settings {
    const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  },

  listRepos(): RepoRecord[] {
    return (db.prepare('SELECT * FROM repos ORDER BY created_at ASC').all() as Record<string, unknown>[]).map(mapRepo);
  },

  getRepo(id: string): RepoRecord | null {
    const row = db.prepare('SELECT * FROM repos WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapRepo(row) : null;
  },

  createRepo(input: { id?: string; name: string; path: string; defaultBranch?: string; verifyCommand?: string }): RepoRecord {
    const name = input.name?.trim();
    if (!name || !input.path?.trim()) throw new RepoStoreError('请填写仓库名称和本地路径', 400);

    const id = input.id || `repo-${Date.now()}`;
    const defaultBranch = input.defaultBranch?.trim() || 'main';
    const verifyCommand = input.verifyCommand?.trim() ?? '';
    try {
      const row = db.prepare(`
        INSERT INTO repos (id, name, path, default_branch, verify_command, created_at)
        VALUES (?, ?, ?, ?, ?, ?) RETURNING *
      `).get(id, name, input.path, defaultBranch, verifyCommand, nowIso())!;
      return mapRepo(row);
    } catch (error) {
      if (error instanceof Error && (error.message.includes('UNIQUE constraint failed: repos.path') ||
          ('code' in error && error.code === 'ERR_SQLITE_ERROR' &&
            db.prepare('SELECT 1 FROM repos WHERE path = ?').get(input.path)))) {
        throw new RepoStoreError('该路径对应的受管仓库已存在', 409);
      }
      throw error;
    }
  },

  updateRepo(id: string, patch: { name?: string; defaultBranch?: string; verifyCommand?: string }): RepoRecord {
    return writeTransaction(db, () => {
      const repo = this.getRepo(id);
      if (!repo) throw new RepoStoreError('找不到受管仓库', 404);

      const name = patch.name?.trim() ?? repo.name;
      if (patch.name !== undefined && !name) throw new RepoStoreError('仓库名称不能为空', 400);

      const defaultBranch = patch.defaultBranch === undefined ? repo.defaultBranch : patch.defaultBranch.trim() || 'main';
      const verifyCommand = patch.verifyCommand?.trim() ?? repo.verifyCommand;
      const row = db.prepare(`
        UPDATE repos SET name = ?, default_branch = ?, verify_command = ? WHERE id = ? RETURNING *
      `).get(name, defaultBranch, verifyCommand, id)!;
      return mapRepo(row);
    });
  },

  deleteRepo(id: string): void {
    writeTransaction(db, () => {
      if (!this.getRepo(id)) throw new RepoStoreError('找不到受管仓库', 404);
      if (db.prepare('SELECT 1 FROM tasks WHERE repo_id = ? LIMIT 1').get(id)) {
        throw new RepoStoreError('该仓库下仍有关联任务，无法删除', 409);
      }
      db.prepare('DELETE FROM repos WHERE id = ?').run(id);
    });
  },

  listWorkers(): WorkerProfile[] {
    return (db.prepare('SELECT * FROM workers ORDER BY created_at ASC').all() as Record<string, unknown>[]).map(mapWorker);
  },

  getWorker(id: string): WorkerProfile | null {
    const row = db.prepare('SELECT * FROM workers WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapWorker(row) : null;
  },

  upsertWorker(input: Omit<WorkerProfile, 'createdAt' | 'status' | 'lastError' | 'reasoningEffort'> & {
    status?: WorkerStatus; reasoningEffort?: ReasoningEffort;
  }): WorkerProfile {
    validateModelConfig(input);
    const row = db.prepare(`
      INSERT INTO workers (id, name, engine, command_path, model, reasoning_effort, permission,
        max_concurrency, extra_args, env_vars, system_prompt, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, engine = excluded.engine,
        command_path = excluded.command_path, model = excluded.model, permission = excluded.permission,
        max_concurrency = excluded.max_concurrency, extra_args = excluded.extra_args,
        env_vars = excluded.env_vars, system_prompt = excluded.system_prompt,
        reasoning_effort = COALESCE(?, workers.reasoning_effort), status = COALESCE(?, workers.status)
      RETURNING *
    `).get(input.id, input.name, input.engine, input.commandPath, input.model.trim(), input.reasoningEffort ?? '',
      input.permission, input.maxConcurrency, JSON.stringify(input.extraArgs || []), JSON.stringify(input.envVars || {}),
      input.systemPrompt || '', input.status || 'AVAILABLE', nowIso(), input.reasoningEffort ?? null, input.status || null)!;
    return mapWorker(row);
  },

  updateWorkerStatus(id: string, status: WorkerStatus, lastError: string | null): void {
    db.prepare('UPDATE workers SET status = ?, last_error = ? WHERE id = ?').run(
      status,
      lastError,
      id
    );
  },

  listTasks(repoId?: string, q?: string): TaskRecord[] {
    const filters: string[] = [];
    const params: Record<string, string> = {};
    if (repoId) {
      filters.push('tasks.repo_id = :repoId');
      params.repoId = repoId;
    }
    if (q?.trim()) {
      filters.push(`(
        instr(lower(tasks.title), lower(:query)) > 0
        OR instr(lower(tasks.requirement), lower(:query)) > 0
        OR instr(lower(tasks.proposal_markdown), lower(:query)) > 0
        OR instr(lower(tasks.summary_report), lower(:query)) > 0
        OR instr(lower(task_siyuan.pulled_markdown), lower(:query)) > 0
      )`);
      params.query = q;
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = db.prepare(`${taskReadSql} ${where} ORDER BY tasks.updated_at DESC`).all(params);
    return rows.map(mapTask);
  },

  listTasksWithSubtasks(repoId?: string): Array<TaskRecord & { subtasks: SubtaskRecord[] }> {
    const tasks = this.listTasks(repoId).map((task) => ({ ...task, subtasks: [] as SubtaskRecord[] }));
    const subtasksByTask = new Map(tasks.map(({ id, subtasks }) => [id, subtasks]));
    const rows = repoId
      ? db.prepare(`
          SELECT subtasks.* FROM subtasks
          JOIN tasks ON tasks.id = subtasks.task_id
          WHERE tasks.repo_id = ?
          ORDER BY subtasks.wave ASC, subtasks.created_at ASC
        `).all(repoId)
      : db.prepare('SELECT * FROM subtasks ORDER BY wave ASC, created_at ASC').all();

    for (const row of rows) {
      const subtask = mapSubtask(row);
      subtasksByTask.get(subtask.taskId)?.push(subtask);
    }
    return tasks;
  },

  getTask(id: string): TaskRecord | null {
    const row = db.prepare(`${taskReadSql} WHERE tasks.id = ?`).get(id);
    return row ? mapTask(row) : null;
  },

  createTask(
    input: { repoId: string; title: string; requirement: string; architectDriver?: string; targetBranch?: string | null },
    siyuanGroup?: SiyuanTaskGroup
  ): TaskRecord {
    return writeTransaction(db, () => {
      if (!this.getRepo(input.repoId)) throw new RepoStoreError('找不到目标仓库', 404);

      const { id } = db.prepare(`
        UPDATE task_id_sequence SET high_water = high_water + 1 RETURNING printf('T-%03d', high_water) AS id
      `).get() as { id: string };
      const now = nowIso();
      db.prepare(
        `INSERT INTO tasks (id, repo_id, title, requirement, architect_driver, status, created_at, updated_at, target_branch)
         VALUES (?, ?, ?, ?, ?, 'NEW', ?, ?, ?)`
      ).run(id, input.repoId, input.title, input.requirement, input.architectDriver || 'antigravity', now, now,
        input.targetBranch?.trim() || null);
      if (siyuanGroup) {
        this.bindSiyuanTask(id, { ...siyuanGroup, docId: null, pendingCreate: null, lastPushedDigest: null });
      }
      return this.getTask(id)!;
    });
  },

  getSiyuanBinding(taskId: string): SiyuanTaskBinding | null {
    const row = db.prepare(`SELECT ${siyuanBindingColumns} FROM task_siyuan WHERE task_id = ?`).get(taskId);
    return row ? mapSiyuanBinding(row) : null;
  },

  /** 保存首次分组或当前分组的文档关联与同步状态。 */
  bindSiyuanTask(taskId: string, binding: SiyuanTaskBinding): SiyuanTaskBinding {
    return writeSiyuanBinding(taskId, binding, false);
  },

  /** 远端移动确认后，一次写入目标分组、文档关联和同步状态。 */
  moveSiyuanTask(taskId: string, binding: SiyuanTaskBinding): SiyuanTaskBinding {
    return writeSiyuanBinding(taskId, binding, true);
  },

  /** 仅在拉取时的分组和文档仍匹配时保存快照。 */
  saveSiyuanSnapshot(taskId: string, group: SiyuanTaskGroup, doc: SiyuanPulledDoc): SiyuanTaskSnapshot | null {
    const { baseUrl, notebookId } = normalizeSiyuanGroup(group);
    const pulledAt = nowIso();
    const result = db.prepare(`
      UPDATE task_siyuan SET pulled_path = ?, pulled_markdown = ?, pulled_at = ?
      WHERE task_id = ? AND base_url = ? AND notebook_id = ? AND doc_id = ?
    `).run(doc.path, doc.markdown, pulledAt, taskId, baseUrl, notebookId, doc.docId);
    return result.changes ? { ...doc, pulledAt } : null;
  },

  getSiyuanSnapshot(taskId: string): SiyuanTaskSnapshot | null {
    const row = db.prepare(`
      SELECT doc_id, pulled_path, pulled_markdown, pulled_at
      FROM task_siyuan WHERE task_id = ? AND pulled_at IS NOT NULL
    `).get(taskId);
    return row ? {
      docId: String(row.doc_id),
      path: String(row.pulled_path),
      markdown: String(row.pulled_markdown),
      pulledAt: String(row.pulled_at),
    } : null;
  },

  publishProposal(id: string, input: ProposalExpectation & {
    proposalMarkdown: string;
    approvalSnapshot?: ApprovalSnapshot;
    subtasks: readonly ProposalSubtaskInput[];
  }): TaskGitResources & { previous: TaskGitResources } {
    return updateInTransaction(() => {
      const task = requireTask(id);
      checkExpectation(task, input);
      if (!hasText(input.proposalMarkdown)) throw new ProposalStoreError('方案正文不能为空', 400);
      return replaceProposalRows(task, input.proposalMarkdown, input.subtasks, 'PENDING_APPROVAL', input.approvalSnapshot);
    });
  },

  approveProposal(id: string, expectedVersion: number, comment = ''): TaskRecord {
    return writeTransaction(db, () => {
      const { task, subtasks } = pendingProposal(id, expectedVersion);
      const repo = this.getRepo(task.repoId);
      if (!repo || !task.approvalSnapshot) throw new ProposalStoreError('缺少审批快照，请重新发布方案', 409);
      const current = inputSnapshot(task, repo, this.listAttachments(id));
      if (current.inputDigest !== task.approvalSnapshot.inputDigest || current.verifyCommand !== task.approvalSnapshot.verifyCommand) {
        throw new ProposalStoreError('审批输入已变化，请重新生成方案', 409);
      }
      const workers = new Map(this.listWorkers().map((worker) => [worker.id, worker]));
      for (const item of subtasks) {
        const worker = workers.get(item.workerId);
        if (!worker || worker.status !== 'AVAILABLE' || (item.kind === 'implement' && worker.permission !== 'workspace-write')) {
          throw new ProposalStoreError(item.id + ' 的工人不可用或缺少写权限，请重新分配', 409);
        }
        if (item.kind === 'verify' && !current.verifyCommand) {
          throw new ProposalStoreError('验证节点需要配置仓库验收命令，请配置后重新规划', 409);
        }
      }
      const now = nowIso();
      const runId = randomUUID();
      const sites = Object.fromEntries(subtasks.map(({ id }) => [id, randomUUID()]));
      const manifest = subtasks.map(({ id, title, prompt, workerId, model, reasoningEffort, wave,
        kind, ownedPaths, requiredPaths, acceptance, maxRetries }) => ({
        id, executionId: sites[id], title, prompt, workerId, model, reasoningEffort, wave,
        kind, ownedPaths, requiredPaths, acceptance, maxRetries,
      }));
      db.prepare('INSERT INTO delivery_evidence (task_id, run_id, stage, evidence, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, runId, 'approval', JSON.stringify({ version: expectedVersion, snapshot: task.approvalSnapshot,
          manifest, comment, proposal: task.proposalMarkdown }), now);
      db.prepare(`UPDATE subtasks SET execution_id = site.value, updated_at = ?
        FROM json_each(?) AS site WHERE subtasks.id = site.key`).run(now, JSON.stringify(sites));
      db.prepare(`UPDATE tasks SET approved_proposal_version = ?, execution_run_id = ?, status = 'RUNNING',
        approval_comment = ?, updated_at = ? WHERE id = ?`).run(expectedVersion, runId, comment, now, id);
      return requireTask(id);
    });
  },

  rejectProposal(id: string, expectedVersion: number, comment = '请调整方案'): TaskRecord {
    return writeTransaction(db, () => {
      requirePendingTask(id, expectedVersion);
      db.prepare(`UPDATE tasks SET status = 'PLANNING', approval_comment = ?, ${clearExecutionSql},
        updated_at = ? WHERE id = ?`).run(comment || '请调整方案', nowIso(), id);
      return requireTask(id);
    });
  },

  reassignPendingSubtask(id: string, expectedVersion: number, subtaskId: string, workerId: string): TaskRecord {
    return this.updatePendingSubtaskConfig(id, expectedVersion, subtaskId, { workerId });
  },

  updatePendingSubtaskConfig(id: string, expectedVersion: number, subtaskId: string,
    patch: ModelConfigPatch & { workerId?: string }): TaskRecord {
    return updateInTransaction(() => {
      const { task, subtasks } = pendingProposal(id, expectedVersion);
      const subtask = subtasks.find((item) => item.id === subtaskId);
      if (!subtask) throw new ProposalStoreError('当前任务下找不到该子任务', 404);
      validateModelConfig(patch);
      if (patch.workerId === undefined && patch.model === undefined && patch.reasoningEffort === undefined) {
        throw new ProposalStoreError('请提供要修改的子任务配置', 400);
      }
      const changedWorker = patch.workerId !== undefined && patch.workerId !== subtask.workerId;
      if (changedWorker) {
        const targetWorker = hasText(patch.workerId) ? this.getWorker(patch.workerId) : null;
        if (!targetWorker) throw new ProposalStoreError('指定的工人不存在', 400);
        if (targetWorker.permission === 'read-only' && subtask.ownedPaths.length > 0) {
          throw new ProposalStoreError(`子任务包含待修改的文件范围，不能指派给只读工人 (${targetWorker.id})`, 400);
        }
      }
      const now = nowIso();
      const version = nextProposalVersion(task);
      db.prepare('UPDATE subtasks SET proposal_version = ?, updated_at = ? WHERE task_id = ?').run(version, now, id);
      if (changedWorker) {
        db.prepare('UPDATE subtasks SET worker_id = ?, reassigned_from = ?, reassigned_at = ? WHERE id = ?')
          .run(patch.workerId!, subtask.workerId, now, subtaskId);
      }
      db.prepare('UPDATE subtasks SET model = ?, reasoning_effort = ? WHERE id = ?')
        .run(patch.model?.trim() ?? (changedWorker ? '' : subtask.model),
          patch.reasoningEffort ?? (changedWorker ? '' : subtask.reasoningEffort), subtaskId);
      db.prepare('UPDATE tasks SET proposal_version = ?, updated_at = ? WHERE id = ?').run(version, now, id);
      return requireTask(id);
    });
  },

  updateSubtaskModelConfig(subtaskId: string, patch: ModelConfigPatch): SubtaskRecord {
    return updateInTransaction(() => {
      validateModelConfig(patch);
      if (patch.model === undefined && patch.reasoningEffort === undefined) {
        throw new ProposalStoreError('请提供要修改的模型或推理强度', 400);
      }
      const subtask = this.getSubtask(subtaskId);
      if (!subtask) throw new ProposalStoreError('找不到子任务', 404);
      if (!['PAUSED', 'PAUSED_QUOTA', 'PAUSED_ATTENTION', 'FAILED'].includes(requireTask(subtask.taskId).status) ||
          !['PENDING', 'PAUSED', 'PAUSED_QUOTA', 'FAILED'].includes(subtask.status)) {
        throw new ProposalStoreError('当前状态不能修改子任务模型配置', 409);
      }
      const row = db.prepare('UPDATE subtasks SET model = ?, reasoning_effort = ?, updated_at = ? WHERE id = ? RETURNING *')
        .get(patch.model?.trim() ?? subtask.model, patch.reasoningEffort ?? subtask.reasoningEffort, nowIso(), subtaskId)!;
      return mapSubtask(row);
    });
  },

  /** 派发前在同一快照内检查任务状态、轮次及全部子任务。 */
  getExecutionPlan(id: string, expectedVersion: number, executionRunId: string): TaskGitResources {
    return writeTransaction(db, () => {
      const plan = requireExecutionPlan(id, expectedVersion, executionRunId);
      checkExpectation(plan.task, { expectedVersion, expectedStatus: 'RUNNING' });
      return plan;
    });
  },

  resetProposal(id: string, expected: ProposalExpectation): { task: TaskRecord; previous: TaskGitResources } {
    return writeTransaction(db, () => {
      const current = requireTask(id);
      checkExpectation(current, expected);
      requireEditableTask(current, false);
      const previous = gitResources(current);
      db.prepare('DELETE FROM subtasks WHERE task_id = ?').run(id);
      db.prepare(`UPDATE tasks SET status = 'NEW', proposal_markdown = '', approval_comment = '', approval_snapshot = NULL,
        ${clearExecutionSql}, updated_at = ? WHERE id = ?`).run(nowIso(), id);
      return { task: requireTask(id), previous };
    });
  },

  resetTaskProposal(id: string): TaskRecord {
    const task = requireTask(id);
    return this.resetProposal(id, { expectedVersion: task.proposalVersion, expectedStatus: task.status }).task;
  },

  deleteTaskWithResources(id: string, expected: ProposalExpectation): TaskGitResources | null {
    return deleteChatFiles<TaskGitResources | null>(() => {
      const task = this.getTask(id);
      if (!task) return { value: null, files: [] };
      checkExpectation(task, expected);
      requireEditableTask(task, false);
      const previous = gitResources(task);
      const attachments = db.prepare('SELECT id, file_path FROM chat_attachments WHERE task_id = ?')
        .all(id) as Array<{ id: string; file_path: string }>;
      // 当前进程的上传会在中止并关闭文件后自行清理，其余文件随任务一并删除。
      const files = attachments.filter((attachment) => !activeChatUploads.has(attachment.id));
      db.prepare('DELETE FROM run_logs WHERE task_id = ?').run(id);
      db.prepare('DELETE FROM task_messages WHERE task_id = ?').run(id);
      db.prepare('DELETE FROM task_attachments WHERE task_id = ?').run(id);
      db.prepare('DELETE FROM subtasks WHERE task_id = ?').run(id);
      db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      return { value: previous, files };
    }, () => {
      for (const upload of activeChatUploads.values()) {
        if (upload.taskId === id) upload.controller.abort(new SupervisorStoreError('上传期间任务已删除', 404));
      }
    });
  },

  deleteTask(id: string): boolean {
    const task = this.getTask(id);
    return !!task && !!this.deleteTaskWithResources(id, { expectedVersion: task.proposalVersion, expectedStatus: task.status });
  },

  recoverInterruptedRuns(): number {
    const now = nowIso();
    const interruptedTasks = db
      .prepare("SELECT id, status FROM tasks WHERE status IN ('RUNNING', 'VERIFYING', 'PLANNING')")
      .all() as Array<{ id: string; status: string }>;

    db.prepare(
      "UPDATE subtasks SET status = 'FAILED', error_message = ?, updated_at = ? WHERE status IN ('RUNNING', 'VERIFYING')"
    ).run('主控台服务重启导致子任务进程中断，Worktree 现场已保留，可点击恢复执行', now);

    for (const row of interruptedTasks) {
      if (row.status === 'PLANNING') {
        db.prepare("UPDATE tasks SET status = 'NEW', updated_at = ? WHERE id = ?").run(now, row.id);
        this.appendLog(row.id, 'warn', '检测到主控台重启前有未完成的规划流程，已自动重置为 NEW');
      } else {
        const report = [
          '【卡点阶段】主控台服务重启中断',
          '【具体原因】主控台进程重启，原运行中的 CLI 子进程已被终止。',
          '',
          '【建议解决方案】',
          '1. 子任务已保留 Worktree 现场，点击右侧「↻ 恢复执行」即可原地续跑。',
          '2. 如需改派其他 CLI，可在「监工对话」下发转派指令。',
        ].join('\n');
        db.prepare("UPDATE tasks SET status = 'PAUSED_ATTENTION', summary_report = ?, updated_at = ? WHERE id = ?").run(
          report,
          now,
          row.id
        );
        this.appendLog(row.id, 'warn', '检测到主控台重启前有未完成的执行进程，已自动转为 PAUSED_ATTENTION 等待恢复');
      }
    }
    return interruptedTasks.length;
  },

  updateTask(
    id: string,
    patch: Partial<{
      status: TaskStatus;
      proposalMarkdown: string;
      proposalVersion: number;
      approvalComment: string;
      integrationBranch: string | null;
      mergeCommit: string | null;
      conflictInfo: MergeConflictInfo | null;
      summaryReport: string;
    }>
  ): TaskRecord {
    return updateInTransaction(() => {
      const current = requireTask(id);
      const version = patch.proposalVersion ?? current.proposalVersion;
      const editsBody = patch.proposalMarkdown !== undefined && patch.proposalMarkdown !== current.proposalMarkdown;
      if (!Number.isSafeInteger(version) || version < current.proposalVersion) {
        throw new ProposalStoreError('方案版本已过期或无效，请重新读取任务', 409);
      }
      if (current.approvedProposalVersion !== null && (editsBody || version !== current.proposalVersion)) {
        throw new ProposalStoreError('已有审批记录，请通过发布操作提交完整的新方案', 409);
      }
      if (editsBody && version === current.proposalVersion && current.status === 'PENDING_APPROVAL') {
        throw new ProposalStoreError('修改待审正文必须发布新版本', 409);
      }
      const now = nowIso();
      const conflictInfo = patch.conflictInfo === undefined ? current.conflictInfo : patch.conflictInfo;
      db.prepare(
        `UPDATE tasks SET
          status = ?, proposal_markdown = ?, proposal_version = ?,
          approval_comment = ?, integration_branch = ?, merge_commit = ?,
          conflict_info = ?, summary_report = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        patch.status ?? current.status,
        patch.proposalMarkdown ?? current.proposalMarkdown,
        version,
        patch.approvalComment ?? current.approvalComment,
        patch.integrationBranch !== undefined ? patch.integrationBranch : current.integrationBranch,
        patch.mergeCommit !== undefined ? patch.mergeCommit : current.mergeCommit,
        conflictInfo === null ? null : JSON.stringify(conflictInfo),
        patch.summaryReport ?? current.summaryReport,
        now,
        id
      );
      return this.getTask(id)!;
    });
  },

  createAttachment(input: Omit<TaskAttachment, 'createdAt'>): TaskAttachment {
    assertAttachmentEditable(input.taskId);
    const createdAt = nowIso();
    db.prepare(
      `INSERT INTO task_attachments (id, task_id, filename, mime_type, size, file_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(input.id, input.taskId, input.filename, input.mimeType, input.size, input.filePath, createdAt);
    return { ...input, createdAt };
  },

  listAttachments(taskId: string): TaskAttachment[] {
    const rows = db.prepare(
      'SELECT * FROM task_attachments WHERE task_id = ? ORDER BY created_at, rowid'
    ).all(taskId);
    return rows.map(mapAttachment);
  },

  getAttachment(id: string): TaskAttachment | null {
    const row = db.prepare('SELECT * FROM task_attachments WHERE id = ?').get(id);
    return row ? mapAttachment(row) : null;
  },

  deleteAttachment(id: string): void {
    const attachment = this.getAttachment(id);
    if (attachment) assertAttachmentEditable(attachment.taskId);
    db.prepare('DELETE FROM task_attachments WHERE id = ?').run(id);
  },

  startChatUpload(input: Omit<TaskAttachment, 'size' | 'createdAt'>, controller: AbortController): void {
    const insertion = db.prepare(`
      INSERT INTO chat_attachments (id, task_id, filename, mime_type, file_path, created_at)
      SELECT ?, id, ?, ?, ?, ? FROM tasks WHERE id = ?
    `).run(input.id, input.filename, input.mimeType, input.filePath, nowIso(), input.taskId);
    if (!insertion.changes) throw new SupervisorStoreError('找不到任务', 404);
    activeChatUploads.set(input.id, { taskId: input.taskId, controller });
  },

  publishChatUpload(taskId: string, id: string, size: number): TaskAttachment {
    const row = db.prepare(`
      UPDATE chat_attachments SET size = ?, created_at = ?
      WHERE task_id = ? AND id = ? AND size IS NULL RETURNING *
    `).get(size, nowIso(), taskId, id);
    if (!row) throw new SupervisorStoreError('上传期间任务已删除', 404);
    return mapAttachment(row);
  },

  finishChatUpload(taskId: string, id: string, published: boolean): void {
    activeChatUploads.delete(id);
    if (!published) {
      db.prepare('DELETE FROM chat_attachments WHERE task_id = ? AND id = ? AND size IS NULL').run(taskId, id);
    }
  },

  getChatAttachment(taskId: string, id: string): TaskAttachment | null {
    const row = db.prepare('SELECT * FROM chat_attachments WHERE task_id = ? AND id = ? AND size IS NOT NULL')
      .get(taskId, id);
    return row ? mapAttachment(row) : null;
  },

  deleteChatDraft(taskId: string, id: string): boolean {
    return deleteChatFiles(() => {
      const files = db.prepare(`
        DELETE FROM chat_attachments WHERE task_id = ? AND id = ? AND size IS NOT NULL AND message_id IS NULL
        RETURNING file_path
      `).all(taskId, id) as Array<{ file_path: string }>;
      return { value: files.length > 0, files };
    });
  },

  deleteExpiredChatDrafts(cutoff: string): number {
    return deleteChatFiles(() => {
      const files = db.prepare(`
        DELETE FROM chat_attachments WHERE created_at <= ? AND size IS NOT NULL AND message_id IS NULL
        RETURNING file_path
      `).all(cutoff) as Array<{ file_path: string }>;
      return { value: files.length, files };
    });
  },

  listSubtasks(taskId: string): SubtaskRecord[] {
    return (
      db.prepare('SELECT * FROM subtasks WHERE task_id = ? ORDER BY wave ASC, created_at ASC').all(taskId) as Record<
        string,
        unknown
      >[]
    ).map(mapSubtask);
  },

  /** 绑定已批准子任务的执行现场，重复启动时须核对同一分支、工作树和基线。 */
  bindSubtaskExecution(
    id: string,
    expected: SubtaskExecutionExpectation,
    site: { worktreePath: string; branchName: string; baseSha: string }
  ): SubtaskRecord {
    return writeTransaction(db, () => {
      const { plan, subtask } = requireSubtaskExecution(id, expected);
      if (plan.task.status !== 'RUNNING' || !['PENDING', 'RUNNING', 'PAUSED', 'PAUSED_QUOTA', 'FAILED'].includes(subtask.status)) {
        throw new ProposalStoreError('当前状态无法启动子任务执行现场', 409);
      }
      if (!site || !hasText(site.worktreePath) || !hasText(site.branchName)) {
        throw new ProposalStoreError('工作树路径和分支名称不能为空', 400);
      }
      const baseSha = fullCommitSha(site.baseSha);
      const sameSite = subtask.worktreePath === site.worktreePath && subtask.branchName === site.branchName &&
        subtask.baseSha?.toLowerCase() === baseSha;
      const bound = subtask.status === 'RUNNING' || subtask.baseSha || subtask.worktreePath || subtask.branchName;
      if (subtask.reviewedSha || (bound && !sameSite)) {
        throw new ProposalStoreError('执行现场已绑定，返工时须先更换现场', 409);
      }
      if (subtask.status === 'RUNNING') return subtask;
      const row = db.prepare(`
        UPDATE subtasks SET worktree_path = ?, branch_name = ?, base_sha = ?, status = ?,
          error_message = NULL, updated_at = ? WHERE id = ? RETURNING *
      `).get(site.worktreePath, site.branchName, baseSha, 'RUNNING', nowIso(), id)!;
      return mapSubtask(row);
    });
  },

  /** 读取同一执行现场已经拒绝的文件树和原始诊断。 */
  listSubtaskScopeRejections(id: string, executionId: string) {
    const rows = db.prepare(`
      SELECT tree_sha, commit_sha, paths FROM subtask_scope_rejections WHERE subtask_id = ? AND execution_id = ?
    `).all(id, executionId) as Array<{ tree_sha: string; commit_sha: string; paths: string }>;
    return new Map(rows.map((row) => [row.tree_sha, { commit: row.commit_sha, paths: JSON.parse(row.paths) as string[] }]));
  },

  /** 在同一事务记录越界文件树并预占返工次数，返回次数或拒绝本次派发。 */
  recordSubtaskScopeRejection(
    id: string,
    expected: SubtaskExecutionExpectation,
    rejection: { treeSha: string; commit: string; paths: string[] },
  ): number | null {
    return writeTransaction(db, () => {
      const { plan, subtask } = requireSubtaskExecution(id, expected);
      if (plan.task.status !== 'RUNNING' || subtask.status !== 'RUNNING') {
        throw new ProposalStoreError('当前执行现场无法登记自动返工', 409);
      }
      const inserted = db.prepare(`
        INSERT INTO subtask_scope_rejections (subtask_id, execution_id, tree_sha, commit_sha, paths)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (subtask_id, execution_id, tree_sha) DO NOTHING
      `).run(id, expected.executionId, fullCommitSha(rejection.treeSha), fullCommitSha(rejection.commit), JSON.stringify(rejection.paths));
      if (!inserted.changes || subtask.retryCount >= subtask.maxRetries) return null;

      const retryCount = subtask.retryCount + 1;
      db.prepare('UPDATE subtasks SET retry_count = ?, updated_at = ? WHERE id = ?').run(retryCount, nowIso(), id);
      return retryCount;
    });
  },

  /** 在同一基线上保存审查通过的完整提交和差异，封存本次子任务执行结果。 */
  recordSubtaskReview(
    id: string,
    expected: SubtaskExecutionExpectation,
    reviewedSha: string,
    diffText: string
  ): SubtaskRecord {
    return writeTransaction(db, () => {
      const { plan, subtask } = requireSubtaskExecution(id, expected);
      const sha = fullCommitSha(reviewedSha);
      if (typeof diffText !== 'string') throw new ProposalStoreError('审查差异必须是文本', 400);
      if (!subtask.baseSha) throw new ProposalStoreError('子任务尚未绑定执行基线', 409);
      if (sha.length !== subtask.baseSha.length) throw new ProposalStoreError('审查提交与执行基线的 SHA 格式不一致', 400);
      if (subtask.kind === 'implement') {
        if (sha === subtask.baseSha || !diffText) throw new ProposalStoreError('开发节点缺少实际交付差异', 409);
      } else if (sha !== subtask.baseSha || diffText || subtask.verdict !== 'PASS' || !subtask.checkedTree) {
        throw new ProposalStoreError('只读节点缺少对应基线的通过结论或存在文件改动', 409);
      }
      if (subtask.status === 'DONE' && subtask.reviewedSha?.toLowerCase() === sha && subtask.diffText === diffText) {
        return subtask;
      }
      if (plan.task.status !== 'RUNNING' || (subtask.status !== 'RUNNING' && subtask.status !== 'VERIFYING') ||
          !subtask.worktreePath || !subtask.branchName || subtask.reviewedSha) {
        throw new ProposalStoreError('当前执行现场无法登记审查结果', 409);
      }
      const row = db.prepare(`
        UPDATE subtasks SET reviewed_sha = ?, diff_text = ?, status = ?, error_message = NULL,
          updated_at = ? WHERE id = ? RETURNING *
      `).get(sha, diffText, 'DONE', nowIso(), id)!;
      return mapSubtask(row);
    });
  },

  /** 返工时分配全新的执行现场，返回旧现场快照以便事务提交后清理 Git 资源。 */
  renewSubtaskExecution(
    id: string,
    expected: SubtaskExecutionExpectation
  ): { subtask: SubtaskRecord; previous: TaskGitResources } {
    return updateInTransaction(() => {
      const { plan, subtask } = requireSubtaskExecution(id, expected);
      const task = plan.task;
      if (!['RUNNING', 'PAUSED', 'PAUSED_QUOTA', 'PAUSED_ATTENTION', 'FAILED', 'DONE'].includes(task.status) ||
          subtask.status === 'RUNNING' || subtask.status === 'VERIFYING') {
        throw new ProposalStoreError('当前状态无法更换子任务执行现场', 409);
      }
      const now = nowIso();
      if (task.status === 'DONE') {
        db.prepare('INSERT INTO delivery_evidence (task_id, run_id, stage, evidence, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(task.id, task.executionRunId, 'previous_delivery', JSON.stringify({
            mergeCommit: task.mergeCommit, report: task.summaryReport, approval: task.approvalSnapshot,
          }), now);
        const integratedIds = plan.subtasks.filter((entry) =>
          entry.id !== id && entry.status === 'DONE' && entry.worktreePath).map((entry) => entry.id);
        if (integratedIds.length) {
          db.prepare(`UPDATE subtasks SET worktree_path = NULL, updated_at = ?
            WHERE id IN (SELECT value FROM json_each(?))`).run(now, JSON.stringify(integratedIds));
        }
        db.prepare(`
          UPDATE tasks SET status = ?, execution_run_id = ?, integration_branch = NULL, merge_commit = NULL,
            approval_snapshot = json_set(approval_snapshot, '$.targetSha', NULL),
            conflict_info = NULL, summary_report = '', updated_at = ? WHERE id = ?
        `).run('RUNNING', randomUUID(), now, task.id);
      } else if (subtask.branchName && task.conflictInfo?.sourceBranch === subtask.branchName) {
        db.prepare("UPDATE tasks SET conflict_info = NULL, summary_report = '', updated_at = ? WHERE id = ?")
          .run(now, task.id);
      }
      db.prepare('DELETE FROM supervisor_cli_sessions WHERE subtask_id = ?').run(id);
      const row = db.prepare(`
        UPDATE subtasks SET execution_id = ?, worktree_path = NULL, branch_name = NULL, session_id = NULL,
          base_sha = NULL, reviewed_sha = NULL, status = ?, retry_count = 0, last_output = '',
          verdict = NULL, checked_tree = NULL, review_summary = NULL,
          diff_text = '', error_message = NULL, updated_at = ? WHERE id = ? RETURNING *
      `).get(randomUUID(), 'PENDING', now, id)!;
      return { subtask: mapSubtask(row), previous: plan };
    });
  },

  clearTaskWorktreePaths(taskId: string): void {
    db.prepare('UPDATE subtasks SET worktree_path = NULL WHERE task_id = ?').run(taskId);
  },

  getSubtask(id: string): SubtaskRecord | null {
    const row = db.prepare('SELECT * FROM subtasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapSubtask(row) : null;
  },

  replaceSubtasksWithResources(
    taskId: string, subtasks: readonly ProposalSubtaskInput[], expected?: ProposalExpectation
  ): TaskGitResources & { previous: TaskGitResources } {
    return writeTransaction(db, () => {
      const task = requireTask(taskId);
      if (expected !== undefined) checkExpectation(task, expected);
      // 兼容旧调用方分步填写正文，仅替换清单时不能进入待审批状态。
      return replaceProposalRows(task, task.proposalMarkdown, subtasks, task.status === 'PLANNING' ? 'PLANNING' : 'NEW');
    });
  },

  replaceSubtasks(taskId: string, subtasks: readonly ProposalSubtaskInput[]): SubtaskRecord[] {
    return this.replaceSubtasksWithResources(taskId, subtasks).subtasks;
  },

  updateSubtask(
    id: string,
    patch: Partial<{
      prompt: string;
      workerId: string;
      model: string;
      reasoningEffort: ReasoningEffort;
      worktreePath: string | null;
      branchName: string | null;
      sessionId: string | null;
      reassignedFrom: string | null;
      reassignedAt: string | null;
      status: SubtaskStatus;
      retryCount: number;
      lastOutput: string;
      diffText: string;
      errorMessage: string | null;
    }>
  ): SubtaskRecord {
    return updateInTransaction(() => {
      let current = this.getSubtask(id);
      if (!current) {
        throw new ProposalStoreError('找不到子任务', 404);
      }
      validateModelConfig(patch);
      const editsModel = (patch.model !== undefined && patch.model.trim() !== current.model) ||
        (patch.reasoningEffort !== undefined && patch.reasoningEffort !== current.reasoningEffort);
      const editsPrompt = patch.prompt !== undefined && patch.prompt !== current.prompt;
      const editsWorker = patch.workerId !== undefined && patch.workerId !== current.workerId;
      if (editsPrompt || editsWorker || editsModel) {
        const task = requireTask(current.taskId);
        if (task.status === 'PENDING_APPROVAL') {
          if (editsPrompt) throw new ProposalStoreError('修改待审子任务指令须发布完整方案', 409);
          this.updatePendingSubtaskConfig(task.id, task.proposalVersion, id, patch);
          current = this.getSubtask(id)!;
        }
      }
      if (current.executionId) {
        const movesBranch = patch.branchName !== undefined && patch.branchName !== current.branchName;
        const releasesTree = current.status === 'DONE' && patch.worktreePath === null;
        const movesTree = patch.worktreePath !== undefined && patch.worktreePath !== current.worktreePath;
        if (movesBranch || (movesTree && !releasesTree)) {
          throw new ProposalStoreError('执行现场变更须使用绑定或返工操作', 409);
        }
        if (current.reviewedSha && patch.diffText !== undefined && patch.diffText !== current.diffText) {
          throw new ProposalStoreError('已审查提交的差异不能被覆盖', 409);
        }
        if (patch.status === 'DONE' && !current.reviewedSha) {
          throw new ProposalStoreError('子任务尚未登记审查通过的提交', 409);
        }
      }
      const now = nowIso();
      db.prepare(
        `UPDATE subtasks SET
          prompt = ?, worker_id = ?, model = ?, reasoning_effort = ?, worktree_path = ?, branch_name = ?, session_id = ?,
          reassigned_from = ?, reassigned_at = ?,
          status = ?, retry_count = ?, last_output = ?, diff_text = ?,
          error_message = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        patch.prompt ?? current.prompt,
        patch.workerId ?? current.workerId,
        patch.model?.trim() ?? (editsWorker ? '' : current.model),
        patch.reasoningEffort ?? (editsWorker ? '' : current.reasoningEffort),
        patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
        patch.branchName !== undefined ? patch.branchName : current.branchName,
        patch.sessionId !== undefined ? patch.sessionId : current.sessionId,
        patch.reassignedFrom !== undefined ? patch.reassignedFrom : current.reassignedFrom,
        patch.reassignedAt !== undefined ? patch.reassignedAt : current.reassignedAt,
        patch.status ?? current.status,
        patch.retryCount ?? current.retryCount,
        patch.lastOutput ?? current.lastOutput,
        patch.diffText ?? current.diffText,
        patch.errorMessage !== undefined ? patch.errorMessage : current.errorMessage,
        now,
        id
      );
      return this.getSubtask(id)!;
    });
  },

  appendLog(
    taskId: string,
    level: RunLogEntry['level'],
    message: string,
    subtaskId: string | null = null,
    workerId: string | null = null
  ): RunLogEntry {
    const now = nowIso();
    const res = db
      .prepare(
        `INSERT INTO run_logs (task_id, subtask_id, worker_id, level, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(taskId, subtaskId, workerId, level, message, now);
    return {
      id: Number(res.lastInsertRowid),
      taskId,
      subtaskId,
      workerId,
      level,
      message,
      createdAt: now,
    };
  },

  listLogs(taskId: string, limit = 300): RunLogEntry[] {
    const rows = db
      .prepare('SELECT * FROM run_logs WHERE task_id = ? ORDER BY id DESC LIMIT ?')
      .all(taskId, limit);
    return rows.reverse().map(mapRunLog);
  },

  listLogsBySource(taskId: string, subtaskId: string | null): RunLogEntry[] {
    const rows = db
      .prepare('SELECT * FROM run_logs WHERE task_id = ? AND subtask_id IS ? ORDER BY id DESC LIMIT 400')
      .all(taskId, subtaskId);
    return rows.reverse().map(mapRunLog);
  },

  listMessages(taskId: string): TaskMessage[] {
    return db.prepare(`${selectMessage} WHERE m.task_id = ? ORDER BY m.id`).all(taskId).map(mapMessage);
  },

  getMessageByRequestId(taskId: string, requestId: string): TaskMessage | null {
    const row = db.prepare(`${selectMessage} WHERE m.task_id = ? AND m.request_id = ?`).get(taskId, requestId);
    return row ? mapMessage(row) : null;
  },

  enqueueUserMessage(taskId: string, input: EnqueueMessageInput): { message: TaskMessage; created: boolean } {
    if (!input.requestId.trim()) throw new SupervisorStoreError('请求编号不能为空', 400);
    return writeTransaction(db, () => {
      const existing = this.getMessageByRequestId(taskId, input.requestId);
      if (existing) return { message: existing, created: false };
      requireChatTask(taskId, input.subtaskId);
      validateModelConfig(input);

      const turnId = randomUUID();
      const result = db.prepare(`
        INSERT INTO task_messages (
          task_id, subtask_id, worker_id, mode, role, content, created_at,
          request_id, turn_id, delivery_mode, delivery_status, delivery_version, model, reasoning_effort
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(taskId, input.subtaskId, input.workerId, input.mode, 'user', input.content, nowIso(),
        input.requestId, turnId, input.deliveryMode, 'queued', 1, input.model?.trim() || null, input.reasoningEffort || null);

      const attachmentIds = [...new Set(input.attachmentIds)];
      if (attachmentIds.length) {
        const bound = db.prepare(`
          UPDATE chat_attachments AS a SET message_id = ?, position = requested.key
          FROM json_each(?) AS requested
          WHERE a.id = requested.value AND a.task_id = ? AND a.size IS NOT NULL AND a.message_id IS NULL
        `).run(result.lastInsertRowid, JSON.stringify(attachmentIds), taskId);
        if (bound.changes !== attachmentIds.length) {
          throw new SupervisorStoreError('聊天附件不存在、已失效或已关联消息', 409);
        }
      }
      return { message: this.getMessageByRequestId(taskId, input.requestId)!, created: true };
    });
  },

  claimNextMessage(taskId: string): TaskMessage | null {
    return writeTransaction(db, () => {
      const next = db.prepare(`
        SELECT id, turn_id FROM task_messages
        WHERE task_id = ? AND role = ? AND delivery_status = ?
          AND NOT EXISTS (
            SELECT id FROM task_messages WHERE task_id = ? AND role = ? AND delivery_status = ?
          )
        ORDER BY id LIMIT 1
      `).get(taskId, 'user', 'queued', taskId, 'user', 'running');
      if (!next) return null;
      db.prepare('UPDATE task_messages SET delivery_status = ?, delivery_version = delivery_version + 1 WHERE id = ?')
        .run('running', next.id);
      return getStoredTurn(taskId, String(next.turn_id))!.userMessage;
    });
  },

  getTurn: getStoredTurn,

  finishTurn(taskId: string, turnId: string, input: {
    expectedVersion: number;
    status: TurnTerminalStatus;
    content?: string;
  }): StoredTurn | null {
    return writeTransaction(db, () => {
      const turn = getStoredTurn(taskId, turnId);
      if (!turn) return null;
      const user = turn.userMessage;
      if (user.deliveryStatus === input.status) return turn;

      const canFinish = user.deliveryStatus === 'running' ||
        (user.deliveryStatus === 'queued' && input.status === 'cancelled');
      if (!canFinish || user.deliveryVersion !== input.expectedVersion) return null;

      const version = input.expectedVersion + 1;
      db.prepare('UPDATE task_messages SET delivery_status = ?, delivery_version = ? WHERE id = ?')
        .run(input.status, version, user.id);
      if (input.content !== undefined) {
        db.prepare(`
          INSERT INTO task_messages (
            task_id, subtask_id, worker_id, mode, role, content, created_at,
            turn_id, delivery_mode, delivery_status, delivery_version, model, reasoning_effort
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(taskId, user.subtaskId, user.workerId, user.mode, 'assistant', input.content, nowIso(),
          turnId, user.deliveryMode!, input.status, version, user.model ?? null, user.reasoningEffort ?? null);
      }
      return getStoredTurn(taskId, turnId);
    });
  },

  getSupervisorCliSession(taskId: string, workerId: string, subtaskId: string | null): string | null {
    const row = db.prepare(`
      SELECT session_id FROM supervisor_cli_sessions WHERE task_id = ? AND worker_id = ? AND subtask_id IS ?
    `).get(taskId, workerId, subtaskId);
    return row ? String(row.session_id) : null;
  },

  upsertSupervisorCliSession(taskId: string, workerId: string, subtaskId: string | null, sessionId: string): void {
    writeTransaction(db, () => {
      requireChatTask(taskId, subtaskId);
      db.prepare(`
        INSERT INTO supervisor_cli_sessions (task_id, worker_id, subtask_id, session_id, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at
      `).run(taskId, workerId, subtaskId, sessionId, nowIso());
    });
  },

  deleteSupervisorCliSession(taskId: string, workerId: string, subtaskId: string | null): void {
    db.prepare('DELETE FROM supervisor_cli_sessions WHERE task_id = ? AND worker_id = ? AND subtask_id IS ?')
      .run(taskId, workerId, subtaskId);
  },

  getChatSession(taskId: string, workerId: string): string | null {
    const row = db.prepare(
      'SELECT session_id FROM chat_sessions WHERE task_id = ? AND worker_id = ?'
    ).get(taskId, workerId) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  },

  listChatSessions(taskId: string): ChatSession[] {
    const rows = db.prepare(
      'SELECT * FROM chat_sessions WHERE task_id = ? ORDER BY worker_id ASC'
    ).all(taskId);
    return rows.map((row) => ({
      taskId,
      workerId: String(row.worker_id),
      sessionId: String(row.session_id),
      updatedAt: String(row.updated_at),
    }));
  },

  upsertChatSession(taskId: string, workerId: string, sessionId: string): void {
    db.prepare(
      `INSERT INTO chat_sessions (task_id, worker_id, session_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (task_id, worker_id) DO UPDATE SET
         session_id = excluded.session_id, updated_at = excluded.updated_at`
    ).run(taskId, workerId, sessionId, nowIso());
  },

  deleteChatSession(taskId: string, workerId: string): void {
    db.prepare('DELETE FROM chat_sessions WHERE task_id = ? AND worker_id = ?').run(taskId, workerId);
  },

  appendMessage(taskId: string, input: Pick<TaskMessage,
    'subtaskId' | 'workerId' | 'mode' | 'role' | 'content' | 'action' | 'model' | 'reasoningEffort'>): TaskMessage {
    validateModelConfig(input);
    const createdAt = nowIso();
    const result = db.prepare(
      `INSERT INTO task_messages (task_id, subtask_id, worker_id, mode, role, content, created_at, model, reasoning_effort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(taskId, input.subtaskId, input.workerId, input.mode, input.role, input.content, createdAt,
      input.model?.trim() || null, input.reasoningEffort || null);
    return { ...input, ...(input.model !== undefined && { model: input.model.trim() }), id: Number(result.lastInsertRowid), taskId, createdAt };
  },
};
