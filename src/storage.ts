import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { z } from 'zod';
import * as schema from './schema.ts';

export const MAX_SUMMARY_LENGTH = 2_000;
export const MAX_DETAILS_LENGTH = 20_000;
export const MAX_SOURCES = 50;

const idSchema = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const safeText = (max: number) => z.string().trim().min(1).max(max);

export const registerProjectInput = z.object({
  id: idSchema,
  name: safeText(160),
  gitRoot: z.string().trim().min(1).max(2_000).optional(),
}).strict();
export const createTaskInput = z.object({
  projectId: idSchema,
  id: idSchema,
  objective: safeText(2_000),
}).strict();
const sourceSchema = z.object({
  reference: safeText(2_000),
  kind: z.enum(['file', 'commit', 'session', 'ticket', 'url', 'other']),
  note: z.string().max(1_000).optional(),
}).strict();
export const saveCheckpointInput = z.object({
  projectId: idSchema,
  taskId: idSchema,
  dedupeKey: idSchema,
  summary: safeText(MAX_SUMMARY_LENGTH),
  details: safeText(MAX_DETAILS_LENGTH),
  sessionAgent: safeText(100),
  sessionId: idSchema.optional(),
  workspace: safeText(2_000),
  coverage: z.object({
    status: z.enum(['complete', 'partial', 'unknown']),
    notes: z.string().trim().max(2_000).default(''),
  }).strict(),
  sources: z.array(sourceSchema).max(MAX_SOURCES),
}).strict();
export const loadTaskInput = z.object({ projectId: idSchema, taskId: idSchema }).strict();
export const loadTaskBriefingInput = loadTaskInput.extend({ sessionId: idSchema }).strict();
export const associateSessionInput = z.object({
  projectId: idSchema, taskId: idSchema, sessionId: idSchema,
  sessionAgent: safeText(100), workspace: safeText(2_000),
}).strict();

export type RegisterProject = z.infer<typeof registerProjectInput>;
export type CreateTask = z.infer<typeof createTaskInput>;
export type SaveCheckpoint = z.infer<typeof saveCheckpointInput>;
export type LoadTask = z.infer<typeof loadTaskInput>;
export type LoadTaskBriefing = z.infer<typeof loadTaskBriefingInput>;
export type AssociateSession = z.infer<typeof associateSessionInput>;

export type ProjectRecord = RegisterProject & { createdAt: string };
export type TaskRecord = CreateTask & { createdAt: string };
export type CheckpointRecord = SaveCheckpoint & {
  id: string;
  status: 'saved';
  createdAt: string;
  sources: Array<SaveCheckpoint['sources'][number] & { verification: 'unverified' }>;
  verification: 'unverified';
};
export type TaskPacket = {
  projectId: string;
  task: TaskRecord;
  checkpoints: CheckpointRecord[];
  limitations: string[];
};
export type TaskBriefing = TaskPacket & {
  session: { sessionId: string; sessionAgent: string; workspace: string };
  omittedCheckpointCount: number;
  truncated: boolean;
};

type SqlRow = Record<string, string | number | bigint | null | Uint8Array>;
const timestamp = (): string => new Date().toISOString();

export function defaultDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MEMORIES_DATA_DIR) return resolve(env.MEMORIES_DATA_DIR);
  const xdg = env.XDG_DATA_HOME;
  const home = env.HOME ?? homedir();
  return resolve(xdg ? join(xdg, 'memories') : join(home, '.local', 'share', 'memories'));
}

export class DataRootError extends Error {
  readonly code = 'configuration_error';
}

export function ensurePrivateDataRoot(dataRoot: string): string {
  const root = resolve(dataRoot);
  mkdirSync(dirname(root), { recursive: true });
  let created = false;
  try { mkdirSync(root, { mode: 0o700 }); created = true; }
  catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
  }
  if (process.platform !== 'win32') {
    if (created) chmodSync(root, 0o700);
    const info = statSync(root);
    if (!info.isDirectory()) throw new DataRootError(`Data root must be a directory: ${root}`);
    const currentUid = process.getuid?.();
    if (currentUid !== undefined && info.uid !== currentUid) throw new DataRootError(`Data root must be owned by the current user: ${root}`);
    const mode = info.mode & 0o777;
    if ((mode & 0o077) !== 0 || (mode & 0o700) !== 0o700) {
      throw new DataRootError(`Data root must be private (mode 0700 or stricter): ${root} currently has mode ${mode.toString(8).padStart(3, '0')}`);
    }
  }
  return realpathSync(root);
}

export class MemoriesStore {
  readonly dataRoot: string;
  readonly databasePath: string;
  readonly #db: Database.Database;

  constructor(dataRoot = defaultDataRoot()) {
    this.dataRoot = ensurePrivateDataRoot(dataRoot);
    this.databasePath = join(this.dataRoot, 'memories.sqlite');
    this.#db = new Database(this.databasePath);
    try {
      this.#db.pragma('busy_timeout = 10000');
      this.#db.pragma('foreign_keys = ON');
      this.#db.pragma('journal_mode = WAL');
      this.migrate();
    }
    catch (error) { this.#db.close(); throw error; }
  }

  close(): void { this.#db.close(); }

  migrate(): void {
    const migrationsFolder = fileURLToPath(new URL('../drizzle/', import.meta.url));
    const lock = new Database(`${this.databasePath}.migration-lock`);
    lock.pragma('busy_timeout = 10000');
    let locked = false;
    try {
      lock.exec('BEGIN IMMEDIATE');
      locked = true;
      migrate(drizzle(this.#db, { schema }), { migrationsFolder });
      lock.exec('COMMIT');
      locked = false;
    } catch (error) {
      if (locked) lock.exec('ROLLBACK');
      throw error;
    } finally {
      lock.close();
    }
  }

  registerProject(raw: unknown): ProjectRecord {
    const input = registerProjectInput.parse(raw);
    this.#db.prepare(`INSERT INTO projects (id, name, git_root, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT DO NOTHING`).run(input.id, input.name, input.gitRoot ?? null, timestamp());
    const existing = this.#db.prepare('SELECT * FROM projects WHERE id = ?').get(input.id) as SqlRow | undefined;
    if (existing) {
      if (existing.name !== input.name || existing.git_root !== (input.gitRoot ?? null)) throw new Error(`Project ID ${input.id} already exists with different registration data`);
      return this.#projectFromRow(existing);
    }
    const rootMatch = input.gitRoot
      ? this.#db.prepare('SELECT id FROM projects WHERE git_root = ?').get(input.gitRoot) as SqlRow | undefined
      : undefined;
    if (rootMatch) throw new Error(`Git root is already associated with project ID ${String(rootMatch.id)}; use that project ID to reuse it`);
    throw new Error(`Project registration conflicted with an existing identity${input.gitRoot ? ` or root hint ${input.gitRoot}` : ''}`);
  }

  createTask(raw: unknown): TaskRecord {
    const input = createTaskInput.parse(raw);
    const project = this.#db.prepare('SELECT id FROM projects WHERE id = ?').get(input.projectId);
    if (!project) throw new Error(`Unknown project: ${input.projectId}`);
    this.#db.prepare(`INSERT INTO tasks (id, project_id, objective, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT DO NOTHING`).run(input.id, input.projectId, input.objective, timestamp());
    const existing = this.#db.prepare('SELECT * FROM tasks WHERE project_id = ? AND objective = ?').get(input.projectId, input.objective) as SqlRow | undefined;
    if (existing) return this.#taskFromRow(existing);
    const idUsed = this.#db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(input.id) as SqlRow | undefined;
    if (idUsed) throw new Error(`Task ID ${input.id} is already in use`);
    throw new Error(`Task creation conflicted with an existing record for project ${input.projectId}`);
  }

  saveCheckpoint(raw: unknown): CheckpointRecord {
    const input = saveCheckpointInput.parse(raw);
    const task = this.#db.prepare('SELECT id FROM tasks WHERE id = ? AND project_id = ?').get(input.taskId, input.projectId);
    if (!task) throw new Error(`Unknown task ${input.taskId} in project ${input.projectId}`);
    const prior = this.#db.prepare('SELECT * FROM checkpoints WHERE project_id = ? AND task_id = ? AND dedupe_key = ?')
      .get(input.projectId, input.taskId, input.dedupeKey) as SqlRow | undefined;
    if (prior) return this.#checkpointFromRow(prior);
    const checkpointId = `cp_${createHash('sha256').update(`${input.projectId}\0${input.taskId}\0${input.dedupeKey}`).digest('hex').slice(0, 24)}`;
    this.#db.prepare(`INSERT INTO checkpoints
      (id, project_id, task_id, dedupe_key, status, summary, details, session_agent, session_id, workspace, coverage, sources, created_at)
      VALUES (?, ?, ?, ?, 'saved', ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`)
      .run(checkpointId, input.projectId, input.taskId, input.dedupeKey, input.summary, input.details, input.sessionAgent,
        input.sessionId ?? null, input.workspace, JSON.stringify(input.coverage), JSON.stringify(input.sources.map((source) => ({ ...source, verification: 'unverified' }))), timestamp());
    const row = this.#db.prepare('SELECT * FROM checkpoints WHERE project_id = ? AND task_id = ? AND dedupe_key = ?')
      .get(input.projectId, input.taskId, input.dedupeKey) as SqlRow;
    return this.#checkpointFromRow(row);
  }

  associateSession(raw: unknown): { projectId: string; taskId: string; sessionId: string; sessionAgent: string; workspace: string; updatedAt: string; switchedFromTaskId?: string; switchedFromProjectId?: string } {
    const input = associateSessionInput.parse(raw);
    const task = this.#db.prepare('SELECT id FROM tasks WHERE id = ? AND project_id = ?').get(input.taskId, input.projectId);
    if (!task) throw new Error(`Unknown task ${input.taskId} in project ${input.projectId}`);
    const prior = this.#db.prepare('SELECT project_id, task_id FROM session_associations WHERE session_id = ?')
      .get(input.sessionId) as SqlRow | undefined;
    const updatedAt = timestamp();
    this.#db.prepare(`INSERT INTO session_associations (project_id, session_id, session_agent, workspace, task_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET
      project_id = excluded.project_id, session_agent = excluded.session_agent, workspace = excluded.workspace,
      task_id = excluded.task_id, updated_at = excluded.updated_at`)
      .run(input.projectId, input.sessionId, input.sessionAgent, input.workspace, input.taskId, updatedAt);
    const switched = prior && (prior.task_id !== input.taskId || prior.project_id !== input.projectId);
    return {
      ...input,
      updatedAt,
      ...(switched ? { switchedFromTaskId: String(prior.task_id), ...(prior.project_id !== input.projectId ? { switchedFromProjectId: String(prior.project_id) } : {}) } : {}),
    };
  }

  loadTask(raw: unknown): TaskPacket | null {
    const input = loadTaskInput.parse(raw);
    const taskRow = this.#db.prepare('SELECT * FROM tasks WHERE id = ? AND project_id = ?').get(input.taskId, input.projectId) as SqlRow | undefined;
    if (!taskRow) return null;
    const checkpointRows = this.#db.prepare(`SELECT * FROM checkpoints WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC, id LIMIT 20`)
      .all(input.projectId, input.taskId) as SqlRow[];
    return {
      projectId: input.projectId,
      task: this.#taskFromRow(taskRow),
      checkpoints: checkpointRows.map((row) => this.#checkpointFromRow(row)),
      limitations: [
        'Source references are recorded caller metadata and have not been independently verified.',
        'Saved checkpoints preserve the caller-reported coverage; partial or unknown coverage may omit work.',
      ],
    };
  }

  loadTaskBriefing(raw: unknown): TaskBriefing | null {
    const input = loadTaskBriefingInput.parse(raw);
    const association = this.#db.prepare(`SELECT session_agent, workspace, task_id FROM session_associations
      WHERE session_id = ? AND project_id = ?`).get(input.sessionId, input.projectId) as SqlRow | undefined;
    if (!association || association.task_id !== input.taskId) throw new Error(`Session ${input.sessionId} is not associated with task ${input.taskId} in project ${input.projectId}`);
    const taskRow = this.#db.prepare('SELECT * FROM tasks WHERE id = ? AND project_id = ?').get(input.taskId, input.projectId) as SqlRow | undefined;
    if (!taskRow) return null;
    const rows = this.#db.prepare(`SELECT * FROM checkpoints WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC, id LIMIT 20`)
      .all(input.projectId, input.taskId) as SqlRow[];
    const total = Number((this.#db.prepare('SELECT count(*) AS count FROM checkpoints WHERE project_id = ? AND task_id = ?')
      .get(input.projectId, input.taskId) as SqlRow).count);
    const checkpoints: CheckpointRecord[] = [];
    let used = 0;
    let truncated = false;
    for (const row of rows) {
      const record = this.#checkpointFromRow(row);
      const size = Buffer.byteLength(JSON.stringify(record));
      if (used + size > 32_000) { truncated = true; continue; }
      checkpoints.push(record);
      used += size;
    }
    return {
      projectId: input.projectId,
      task: this.#taskFromRow(taskRow),
      session: { sessionId: input.sessionId, sessionAgent: String(association.session_agent), workspace: String(association.workspace) },
      checkpoints,
      omittedCheckpointCount: Math.max(0, total - checkpoints.length),
      truncated: truncated || total > rows.length,
      limitations: [
        'Source references are recorded caller metadata and have not been independently verified.',
        'Saved checkpoints preserve the caller-reported coverage; partial or unknown coverage may omit work.',
        'Project knowledge is not present unless explicitly stored; task history is not treated as project documentation.',
        'No extraction, semantic search, or automatic task association is performed.',
      ],
    };
  }

  #projectFromRow(row: SqlRow): ProjectRecord {
    return { id: String(row.id), name: String(row.name), ...(row.git_root === null ? {} : { gitRoot: String(row.git_root) }), createdAt: String(row.created_at) };
  }
  #taskFromRow(row: SqlRow): TaskRecord {
    return { id: String(row.id), projectId: String(row.project_id), objective: String(row.objective), createdAt: String(row.created_at) };
  }
  #checkpointFromRow(row: SqlRow): CheckpointRecord {
    const sources = JSON.parse(String(row.sources)) as Array<z.infer<typeof sourceSchema> & { verification: 'unverified' }>;
    return {
      id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), dedupeKey: String(row.dedupe_key),
      status: 'saved', summary: String(row.summary), details: String(row.details), sessionAgent: String(row.session_agent),
      ...(row.session_id === null ? {} : { sessionId: String(row.session_id) }), workspace: String(row.workspace),
      coverage: JSON.parse(String(row.coverage)) as SaveCheckpoint['coverage'], sources, createdAt: String(row.created_at), verification: 'unverified',
    };
  }
}
