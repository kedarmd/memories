import { KnowledgeStore } from './knowledge-store.ts';
import { createHash, randomUUID } from 'node:crypto';
import { kill } from 'node:process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { z } from 'zod';
import * as schema from './schema.ts';
import { findProjectRootConflict, hasLocalBranch, hasSameGitIdentity, inspectRepositoryPath, repositoryIdentity, suggestUniqueProjectId } from './project-management.ts';

export const MAX_SUMMARY_LENGTH = 2_000;
export const MAX_DETAILS_LENGTH = 20_000;
export const MAX_SOURCES = 50;
export const MAX_EXTRACTION_INPUT_BYTES = 24_000;
export const MAX_EXTRACTION_OUTPUT_BYTES = 32_000;
export const MAX_EXTRACTION_ATTEMPTS = 3;
export const MAX_QUEUED_EXTRACTION_JOBS = 100;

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
  lifecycleVersion: z.number().int().nonnegative().optional(),
  workspace: safeText(2_000),
  coverage: z.object({
    status: z.enum(['complete', 'partial', 'unknown']),
    notes: z.string().trim().max(2_000).default(''),
  }).strict(),
  sources: z.array(sourceSchema).max(MAX_SOURCES),
}).strict();
export const updateCheckpointInput = saveCheckpointInput.extend({ sessionId: idSchema }).strict();
export const loadTaskInput = z.object({ projectId: idSchema, taskId: idSchema }).strict();
export const loadTaskBriefingInput = loadTaskInput.extend({ sessionId: idSchema }).strict();
export const projectScopeInput = z.object({ projectId: idSchema }).strict();
export const browserPageInput = z.object({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();
export const browserProjectPageInput = browserPageInput;
export const browserProjectListInput = browserPageInput.extend({ archived: z.coerce.boolean().default(false) }).strict();
export const browserProjectPreviewInput = z.object({ path: z.string().trim().min(1).max(2_000) }).strict();
export const browserProjectRegisterInput = z.object({
  path: z.string().trim().min(1).max(2_000), id: idSchema, name: safeText(160),
  branch: z.string().trim().max(240).nullable(), initialRefresh: z.boolean(),
  expectedGitRoot: z.string().trim().min(1).max(2_000), expectedIdentity: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
export const projectUpdateInput = z.object({ projectId: idSchema, name: safeText(160).optional(), path: z.string().trim().min(1).max(2_000).optional(), branch: z.string().trim().min(1).max(240).optional(), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(), expectedIdentity: z.string().regex(/^[a-f0-9]{64}$/u).optional() })
  .strict().refine((value) => value.name !== undefined || value.path !== undefined || value.branch !== undefined, 'Provide a display name, repository path or branch to update.');
export const projectUpdatePreviewInput = z.object({ projectId: idSchema, path: z.string().trim().min(1).max(2_000).optional(), branch: z.string().trim().min(1).max(240).optional() }).strict();
export const projectRestoreInput = projectScopeInput.extend({ expectedIdentity: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict();
export const browserTaskPageInput = projectScopeInput.extend(browserPageInput.shape).strict();
export const associateSessionInput = z.object({
  projectId: idSchema, taskId: idSchema, sessionId: idSchema,
  sessionAgent: safeText(100), workspace: safeText(2_000),
}).strict();
export const configureExecutorInput = z.object({
  provider: z.literal('codex-cli'),
  model: safeText(120),
  consentCategories: z.array(z.enum(['checkpoint-text', 'source-reference-metadata', 'repository-source-files'])).max(3),
  enabled: z.literal(true),
}).strict();
export const enqueueExtractionInput = z.object({ projectId: idSchema, taskId: idSchema, checkpointId: idSchema, idempotencyKey: idSchema }).strict();
export const inspectExtractionInput = z.object({ projectId: idSchema, taskId: idSchema, jobId: idSchema }).strict();
export const retryExtractionInput = inspectExtractionInput;
export const extractionProposalSchema = z.object({
  checkpointId: idSchema,
  status: z.literal('proposed-unverified'),
  claims: z.array(z.object({
    kind: z.enum(['candidate-claim', 'decision', 'progress', 'constraint', 'failed-attempt', 'next-step', 'uncertainty']),
    text: z.string().trim().min(1).max(1_500),
    epistemicStatus: z.enum(['reported', 'observed', 'pending-validation']),
    sourceReferences: z.array(z.string().max(2_000)).max(MAX_SOURCES),
    uncertainty: z.string().trim().max(1_000).nullable(),
  }).strict()).max(40),
  uncertainties: z.array(z.string().trim().min(1).max(1_000)).max(20),
}).strict();

export type RegisterProject = z.infer<typeof registerProjectInput>;
export type CreateTask = z.infer<typeof createTaskInput>;
export type SaveCheckpoint = z.infer<typeof saveCheckpointInput>;
export type UpdateCheckpoint = z.infer<typeof updateCheckpointInput>;
export type LoadTask = z.infer<typeof loadTaskInput>;
export type LoadTaskBriefing = z.infer<typeof loadTaskBriefingInput>;
export type AssociateSession = z.infer<typeof associateSessionInput>;
export type ConfigureExecutor = z.infer<typeof configureExecutorInput>;
export type ExtractionProposal = z.infer<typeof extractionProposalSchema>;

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
  omittedCheckpointCount: number;
  truncated: boolean;
  limitations: string[];
};
export type TaskBriefing = TaskPacket & {
  lifecycleVersion: number;
  session: { sessionId: string; sessionAgent: string; workspace: string };
  checkpoints: BriefingCheckpoint[];
  omittedCheckpointCount: number;
  truncated: boolean;
};
export type BriefingCheckpoint = Omit<CheckpointRecord, 'sources'> & {
  sources: CheckpointRecord['sources'];
  metadataTruncated?: true;
  detailsTruncated: boolean;
  sourcesOmitted: boolean;
  omittedSourceCount: number;
};

const MAX_BRIEFING_CHECKPOINT_BYTES = 32_000;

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

export function redactExtractionText(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED_TOKEN]')
    .replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@[^\s/]+/gi, '[REDACTED_URL_CREDENTIALS]')
    .replace(/(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/gi, '$1[REDACTED_AUTHORIZATION]')
    .replace(/((?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED_SECRET]');
}

function redactDiagnostic(value: string): string {
  return redactExtractionText(value).replace(/(?:\/home\/[^\s:]+|\/tmp\/[^\s:]+)/g, '[LOCAL_PATH]');
}

export function linuxProcessGroupMembers(processGroupId: number): number[] {
  return readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).flatMap((entry) => {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
      if (fields[0] === 'Z' || fields[0] === 'X') return [];
      const memberGroupId = Number(fields[2]);
      if (!Number.isInteger(memberGroupId)) throw new Error(`Could not inspect process group for PID ${entry}`);
      return memberGroupId === processGroupId ? [Number(entry)] : [];
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
  });
}

function terminateProcessGroup(pid: number, expectedIdentity: string): void {
  const members = linuxProcessGroupMembers(pid);
  const separator = expectedIdentity.lastIndexOf(':');
  const expectedBootId = expectedIdentity.slice(0, separator);
  const expectedStartTime = expectedIdentity.slice(separator + 1);
  if (separator < 0 || !expectedBootId || !/^\d+$/.test(expectedStartTime)) {
    if (members.length === 0) return;
    throw new Error('Persisted executor identity lacks a Linux boot ID; refusing process-group recovery');
  }
  const currentBootId = linuxBootId();
  if (currentBootId && currentBootId !== expectedBootId) return;
  const leader = linuxProcessStat(pid);
  if (!currentBootId && (members.length > 0 || leader)) throw new Error('Cannot establish Linux boot identity; refusing process-group recovery');
  if (leader && (leader.startTime !== expectedStartTime || leader.processGroupId !== pid)) {
    if (members.length === 0) return;
    throw new Error('Executor PID identity was reused or moved to another group; refusing to signal the mismatched process group');
  }
  if (!leader && members.length === 0) return;
  if (!leader) throw new Error('Cannot establish ownership of leaderless executor process group; inspect remaining processes and restart Memories after they exit');
  const identityMatches = () => {
    const bootId = linuxBootId();
    if (bootId !== expectedBootId) return false;
    const currentLeader = linuxProcessStat(pid);
    return Boolean(currentLeader && currentLeader.startTime === expectedStartTime && currentLeader.processGroupId === pid);
  };
  const send = (signal: NodeJS.Signals) => { try { kill(-pid, signal); } catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error; } };
  const waitEmpty = (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (linuxProcessGroupMembers(pid).length === 0) return true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    return linuxProcessGroupMembers(pid).length === 0;
  };
  send('SIGTERM');
  if (waitEmpty(1_000)) return;
  if (!identityMatches()) throw new Error('Executor process-group ownership became ambiguous after SIGTERM; refusing SIGKILL escalation');
  send('SIGKILL');
  if (!waitEmpty(2_000)) throw new Error('Could not confirm executor process-group cleanup; refusing to accept another worker');
}

export function linuxProcessStartTime(pid: number): string | null {
  return linuxProcessStat(pid)?.startTime ?? null;
}

function linuxProcessStat(pid: number): { startTime: string; processGroupId: number } | null {
  if (process.platform !== 'linux') return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fieldsAfterCommand = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    const processGroupId = Number(fieldsAfterCommand[2]);
    const startTime = fieldsAfterCommand[19];
    return Number.isInteger(processGroupId) && startTime ? { processGroupId, startTime } : null;
  } catch { return null; }
}

function linuxBootId(): string | null {
  if (process.platform !== 'linux') return null;
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; }
  catch { return null; }
}

export function linuxProcessIdentity(pid: number): string | null {
  const bootId = linuxBootId();
  const processStat = linuxProcessStat(pid);
  return bootId && processStat ? `${bootId}:${processStat.startTime}` : null;
}

function removeExtractionTree(path: string): void {
  try {
    const info = lstatSync(path);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      chmodSync(path, 0o700);
      for (const entry of readdirSync(path)) removeExtractionTree(join(path, entry));
    } else if (info.isFile()) chmodSync(path, 0o600);
  } catch { /* Already absent. */ }
  rmSync(path, { recursive: true, force: true });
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
  readonly knowledge: KnowledgeStore;
  readonly #db: Database.Database;

  constructor(dataRoot = defaultDataRoot()) {
    this.dataRoot = ensurePrivateDataRoot(dataRoot);
    this.databasePath = join(this.dataRoot, 'memories.sqlite');
    this.#db = new Database(this.databasePath);
    this.knowledge = new KnowledgeStore(this.#db, redactExtractionText);
    try {
      this.#db.pragma('busy_timeout = 10000');
      this.#db.pragma('foreign_keys = ON');
      this.#db.pragma('journal_mode = WAL');
      this.migrate();
    }
    catch (error) { this.#db.close(); throw error; }
  }

  close(): void { this.#db.close(); }

  listProjects(raw: unknown = {}) {
    const page = browserProjectListInput.parse(raw);
    const archivedWhere = page.archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL';
    const total = Number((this.#db.prepare(`SELECT count(*) AS total FROM projects WHERE ${archivedWhere}`).get() as SqlRow).total);
    const rows = this.#db.prepare(`SELECT id,name,git_root,created_at,archived_at FROM projects WHERE ${archivedWhere} ORDER BY name COLLATE NOCASE,id LIMIT ? OFFSET ?`)
      .all(page.limit, page.offset) as SqlRow[];
    const items = rows.map((row) => {
      return {
        id: String(row.id), name: String(row.name), ...(row.git_root === null ? {} : { gitRoot: String(row.git_root) }),
        createdAt: String(row.created_at), archivedAt: row.archived_at === null ? null : String(row.archived_at),
        knowledge: this.knowledge.summaryStored({ projectId: String(row.id) }),
      };
    });
    return { items, offset: page.offset, limit: page.limit, total, hasMore: page.offset + items.length < total };
  }

  getProject(raw: unknown) {
    const { projectId } = projectScopeInput.parse(raw);
    const row = this.#db.prepare('SELECT id,name,git_root,created_at,archived_at FROM projects WHERE id=?').get(projectId) as SqlRow | undefined;
    if (!row) return null;
    return { id: String(row.id), name: String(row.name), ...(row.git_root === null ? {} : { gitRoot: String(row.git_root) }),
      createdAt: String(row.created_at), archivedAt: row.archived_at === null ? null : String(row.archived_at),
      knowledge: { ...this.knowledge.summaryStored({ projectId }), ...this.knowledge.inspectStored({ projectId }) } };
  }

  projectArchived(projectId: string): boolean {
    const row = this.#db.prepare('SELECT archived_at FROM projects WHERE id=?').get(projectId) as SqlRow | undefined;
    if (!row) throw new Error(`Unknown project: ${projectId}`);
    return row.archived_at !== null;
  }

  previewBrowserProject(raw: unknown) {
    const input = browserProjectPreviewInput.parse(raw);
    const repository = inspectRepositoryPath(input.path);
    const suggestion = suggestUniqueProjectId(this.#db, repository.gitRoot);
    return { ...repository, identity: repositoryIdentity(repository.gitRoot), ...suggestion };
  }

  async registerBrowserProject(raw: unknown, cancelled: () => boolean) {
    const input = browserProjectRegisterInput.parse(raw);
    const repository = inspectRepositoryPath(input.path);
    const currentIdentity = repositoryIdentity(repository.gitRoot);
    if (repository.gitRoot !== input.expectedGitRoot || currentIdentity !== input.expectedIdentity) throw new Error('The repository changed after preview. Inspect it again and confirm the current repository.');
    if (cancelled()) throw new Error('Project registration was cancelled before confirmation.');
    if (!hasLocalBranch(repository.gitRoot, input.branch ?? '')) {
      if (input.branch) throw new Error(`Local branch ${input.branch} does not exist in the selected repository.`);
    }
    const suggestion = suggestUniqueProjectId(this.#db, repository.gitRoot);
    if (suggestion.conflictProjectId) throw new Error(`Repository is already registered as ${suggestion.conflictProjectId}; select it from the project list.`);
    const project = this.registerProject({ id: input.id, name: input.name, gitRoot: repository.gitRoot });
    this.#db.prepare('UPDATE projects SET git_identity=? WHERE id=?').run(currentIdentity, input.id);
    let branch: string | null = null;
    let branchError: string | null = null;
    let refresh: unknown = null;
    let refreshError: string | null = input.initialRefresh && !input.branch ? 'Select a local primary branch before requesting the optional local refresh.' : null;
    if (input.branch) {
      try { branch = String(this.knowledge.configure({ projectId: input.id, branch: input.branch }).branch); }
      catch (error) { branchError = error instanceof Error ? error.message : String(error); }
    }
    if (input.initialRefresh && branch) {
      try { refresh = await this.knowledge.enqueue({ projectId: input.id, mode: 'local' }, cancelled); }
      catch (error) { refreshError = error instanceof Error ? error.message : String(error); }
    }
    return { project, branch, branchError, refresh, refreshError };
  }

  archiveProject(raw: unknown) {
    const { projectId } = projectScopeInput.parse(raw);
    return this.#db.transaction(() => {
      const project = this.#db.prepare('SELECT archived_at FROM projects WHERE id=?').get(projectId) as SqlRow | undefined;
      if (!project) throw new Error(`Unknown project: ${projectId}`);
      if (project.archived_at !== null) return { projectId, archived: true, changed: false };
      const extraction = this.#db.prepare(`SELECT count(*) AS n FROM extraction_jobs WHERE project_id=? AND status IN ('queued','running')`).get(projectId) as SqlRow;
      const refresh = this.#db.prepare(`SELECT count(*) AS n FROM refresh_jobs WHERE project_id=? AND status IN ('queued','running')`).get(projectId) as SqlRow;
      if (Number(extraction.n) || Number(refresh.n)) throw new Error('Project has queued or running work. Wait for it to finish or fail, inspect it, then archive again.');
      this.#db.prepare('DELETE FROM session_associations WHERE project_id=?').run(projectId);
      this.#db.prepare('DELETE FROM refresh_provider_settings WHERE project_id=?').run(projectId);
      this.#db.prepare('UPDATE projects SET archived_at=?,lifecycle_version=lifecycle_version+1 WHERE id=? AND archived_at IS NULL').run(timestamp(), projectId);
      return { projectId, archived: true, changed: true };
    }).immediate();
  }

  previewProjectRestore(raw: unknown) {
    const { projectId } = projectScopeInput.parse(raw);
    const project = this.#db.prepare('SELECT archived_at,git_root,git_identity FROM projects WHERE id=?').get(projectId) as SqlRow | undefined;
    if (!project) throw new Error(`Unknown project: ${projectId}`);
    if (project.archived_at === null) throw new Error('Project is already active.');
    if (!project.git_root) return { projectId, gitRoot: null, identity: null, identityStatus: 'not-configured' as const };
    let gitRoot: string;
    let identity: string;
    try {
      gitRoot = inspectRepositoryPath(String(project.git_root)).gitRoot;
      identity = repositoryIdentity(gitRoot);
    } catch { throw new Error('The archived repository is missing or cannot be verified. Reconnect the original Git repository before restoring.'); }
    if (project.git_identity !== null && identity !== String(project.git_identity)) throw new Error('The archived repository identity changed. Restore is blocked; verify the original repository and update its identity explicitly.');
    return { projectId, gitRoot, identity, identityStatus: project.git_identity === null ? 'legacy-unverified' as const : 'verified' as const };
  }

  restoreProject(raw: unknown) {
    const { projectId, expectedIdentity } = projectRestoreInput.parse(raw);
    return this.#db.transaction(() => {
      const project = this.#db.prepare('SELECT archived_at,git_root,git_identity FROM projects WHERE id=?').get(projectId) as SqlRow | undefined;
      if (!project) throw new Error(`Unknown project: ${projectId}`);
      if (project.archived_at === null) return { projectId, archived: false, changed: false };
      if (project.git_root) {
        let currentIdentity: string;
        let actualRoot: string;
        try {
          const inspected = inspectRepositoryPath(String(project.git_root));
          actualRoot = inspected.gitRoot;
          currentIdentity = repositoryIdentity(actualRoot);
        } catch { throw new Error('The archived repository is missing or cannot be verified. Reconnect the original Git repository before restoring.'); }
        if (expectedIdentity !== undefined && expectedIdentity !== currentIdentity) throw new Error('The repository changed after restore preview. Inspect its current identity and confirm again.');
        if (project.git_identity !== null && currentIdentity !== String(project.git_identity)) throw new Error('The archived repository identity changed. Restore is blocked; verify the original repository and update its identity explicitly.');
        if (project.git_identity === null && expectedIdentity === undefined) throw new Error('This legacy repository identity cannot be verified historically. Review the current repository and explicitly confirm its identity before restoring.');
        const conflicts = this.#db.prepare('SELECT id,git_root FROM projects WHERE id<>? AND archived_at IS NULL AND git_root IS NOT NULL').all(projectId) as SqlRow[];
        const conflict = conflicts.find((candidate) => {
          try { return inspectRepositoryPath(String(candidate.git_root)).gitRoot === actualRoot; } catch { return resolve(String(candidate.git_root)) === actualRoot; }
        });
        if (conflict) throw new Error(`Repository root is already used by active project ${String(conflict.id)}; resolve the identity conflict before restoring.`);
      }
      this.#db.prepare('UPDATE projects SET archived_at=NULL,lifecycle_version=lifecycle_version+1 WHERE id=? AND archived_at IS NOT NULL').run(projectId);
      return { projectId, archived: false, changed: true };
    }).immediate();
  }

  updateProject(raw: unknown) {
    const input = projectUpdateInput.parse(raw);
    const row = this.#db.prepare('SELECT id,name,git_root,archived_at,git_identity,lifecycle_version FROM projects WHERE id=?').get(input.projectId) as SqlRow | undefined;
    if (!row) throw new Error(`Unknown project: ${input.projectId}`);
    if (row.archived_at !== null) throw new Error(`Project ${input.projectId} is archived; restore it before changing settings.`);
    const currentRoot = row.git_root === null ? null : String(row.git_root);
    if (currentRoot && row.git_identity !== null) {
      let currentIdentity: string;
      try { currentIdentity = repositoryIdentity(currentRoot); }
      catch { throw new Error('The registered repository identity cannot be verified at its current path. Settings changes are blocked.'); }
      if (currentIdentity !== String(row.git_identity)) throw new Error('The repository identity at the registered path changed. Settings changes are blocked; do not replace its stored identity.');
    }
    const proposedRoot = input.path === undefined ? currentRoot : inspectRepositoryPath(input.path).gitRoot;
    const rootChanged = proposedRoot !== currentRoot;
    if (rootChanged) {
      if (!currentRoot || !hasSameGitIdentity(currentRoot, proposedRoot!)) throw new Error('The proposed repository does not have the same verifiable Git identity. Keep the existing root or create a separate project.');
      const conflict = findProjectRootConflict(this.#db, input.projectId, proposedRoot!);
      if (conflict) throw new Error(`The proposed repository identity is already registered as ${conflict}.`);
    }
    const queuedExtraction = Number((this.#db.prepare(`SELECT count(*) AS n FROM extraction_jobs WHERE project_id=? AND status IN ('queued','running')`).get(input.projectId) as SqlRow).n);
    const queuedRefresh = Number((this.#db.prepare(`SELECT count(*) AS n FROM refresh_jobs WHERE project_id=? AND status IN ('queued','running')`).get(input.projectId) as SqlRow).n);
    if (queuedExtraction || queuedRefresh) throw new Error('Project has queued or running work. Wait for it to finish or fail, inspect it, then change settings.');
    const currentBranch = (this.#db.prepare('SELECT branch FROM knowledge_projects WHERE project_id=?').get(input.projectId) as SqlRow | undefined)?.branch;
    const branch = input.branch ?? (rootChanged && currentBranch ? String(currentBranch) : undefined);
    if (branch && !hasLocalBranch(proposedRoot ?? '', branch)) throw new Error(`Local branch ${branch} does not exist in the proposed repository.`);
    const liveProposedIdentity = proposedRoot ? repositoryIdentity(proposedRoot) : null;
    if (input.expectedRevision && input.expectedRevision !== this.#projectRevision(input.projectId)) throw new Error('Project settings changed after preview. Reload settings and review the updated values.');
    if (input.expectedIdentity && liveProposedIdentity !== input.expectedIdentity) throw new Error('The proposed repository changed after preview. Inspect it again before saving settings.');
    const nextIdentity = row.git_identity === null ? null : liveProposedIdentity;
    return this.#db.transaction(() => {
      this.#db.prepare('UPDATE projects SET name=?,git_root=?,git_identity=?,lifecycle_version=lifecycle_version+? WHERE id=?').run(input.name ?? String(row.name), proposedRoot, nextIdentity, rootChanged ? 1 : 0, input.projectId);
      if (rootChanged) {
        this.#db.prepare('DELETE FROM session_associations WHERE project_id=?').run(input.projectId);
        this.#db.prepare('DELETE FROM refresh_provider_settings WHERE project_id=?').run(input.projectId);
      }
      if (input.branch) this.knowledge.configure({ projectId: input.projectId, branch: input.branch });
      return { projectId: input.projectId, name: input.name ?? String(row.name), gitRoot: proposedRoot, branch: branch ?? null,
        rootChanged, invalidatedSessionAssociations: rootChanged };
    }).immediate();
  }

  previewProjectUpdate(raw: unknown) {
    const input = projectUpdatePreviewInput.parse(raw);
    const row = this.#db.prepare('SELECT id,name,git_root,archived_at,git_identity,lifecycle_version FROM projects WHERE id=?').get(input.projectId) as SqlRow | undefined;
    if (!row) throw new Error(`Unknown project: ${input.projectId}`);
    if (row.archived_at !== null) throw new Error(`Project ${input.projectId} is archived; restore it before changing settings.`);
    const currentRoot = row.git_root === null ? null : String(row.git_root);
    if (currentRoot && row.git_identity !== null) {
      let currentIdentity: string;
      try { currentIdentity = repositoryIdentity(currentRoot); }
      catch { throw new Error('The registered repository identity cannot be verified at its current path. Settings changes are blocked.'); }
      if (currentIdentity !== String(row.git_identity)) throw new Error('The repository identity at the registered path changed. Settings changes are blocked; do not replace its stored identity.');
    }
    const proposedRoot = input.path === undefined ? currentRoot : inspectRepositoryPath(input.path).gitRoot;
    const rootChanged = proposedRoot !== currentRoot;
    if (rootChanged) {
      if (!currentRoot || !hasSameGitIdentity(currentRoot, proposedRoot!)) throw new Error('The proposed repository does not have the same verifiable Git identity. Keep the existing root or create a separate project.');
      const conflict = findProjectRootConflict(this.#db, input.projectId, proposedRoot!);
      if (conflict) throw new Error(`The proposed repository identity is already registered as ${conflict}.`);
    }
    const branch = input.branch ?? (rootChanged ? (this.#db.prepare('SELECT branch FROM knowledge_projects WHERE project_id=?').get(input.projectId) as SqlRow | undefined)?.branch : undefined);
    if (branch && !hasLocalBranch(proposedRoot ?? '', String(branch))) throw new Error(`Local branch ${String(branch)} does not exist in the proposed repository.`);
    const identity = proposedRoot ? repositoryIdentity(proposedRoot) : null;
    const activeJobs = Number((this.#db.prepare(`SELECT count(*) AS n FROM extraction_jobs WHERE project_id=? AND status IN ('queued','running')`).get(input.projectId) as SqlRow).n) +
      Number((this.#db.prepare(`SELECT count(*) AS n FROM refresh_jobs WHERE project_id=? AND status IN ('queued','running')`).get(input.projectId) as SqlRow).n);
    const sessions = Number((this.#db.prepare('SELECT count(*) AS n FROM session_associations WHERE project_id=?').get(input.projectId) as SqlRow).n);
    return { projectId: input.projectId, gitRoot: proposedRoot, branch: branch ? String(branch) : null, rootChanged, identity,
      identityStatus: row.git_identity === null && proposedRoot ? 'legacy-unverified' as const : 'verified' as const,
      expectedRevision: this.#projectRevision(input.projectId),
      activeJobs, sessionAssociations: rootChanged ? sessions : 0, providerSourceConsentWillBeRevoked: rootChanged };
  }

  #projectRevision(projectId: string): string {
    const row = this.#db.prepare('SELECT id,name,git_root,git_identity,archived_at,lifecycle_version FROM projects WHERE id=?').get(projectId) as SqlRow | undefined;
    if (!row) throw new Error(`Unknown project: ${projectId}`);
    const branch = this.#db.prepare('SELECT branch FROM knowledge_projects WHERE project_id=?').get(projectId) as SqlRow | undefined;
    return createHash('sha256').update(JSON.stringify([row.id, row.name, row.git_root, row.git_identity, row.archived_at, row.lifecycle_version, branch?.branch ?? null])).digest('hex');
  }

  listTasks(raw: unknown) {
    const { projectId, offset, limit } = browserTaskPageInput.parse(raw);
    if (!this.#db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new Error('Unknown project');
    const total = Number((this.#db.prepare('SELECT count(*) AS total FROM tasks WHERE project_id=?').get(projectId) as SqlRow).total);
    const items = this.#db.prepare(`SELECT t.id,t.project_id,t.objective,t.created_at,
      count(c.id) AS checkpoint_count,max(c.created_at) AS latest_checkpoint_at
      FROM tasks t LEFT JOIN checkpoints c ON c.project_id=t.project_id AND c.task_id=t.id
      WHERE t.project_id=? GROUP BY t.id ORDER BY t.created_at DESC,t.id LIMIT ? OFFSET ?`)
      .all(projectId, limit, offset).map((value) => {
        const row = value as SqlRow;
        return {
          id: String(row.id), projectId: String(row.project_id), objective: String(row.objective), createdAt: String(row.created_at),
          checkpointCount: Number(row.checkpoint_count), ...(row.latest_checkpoint_at === null ? {} : { latestCheckpointAt: String(row.latest_checkpoint_at) }),
        };
      });
    return { items, offset, limit, total, hasMore: offset + items.length < total };
  }

  migrate(): void {
    const migrationsFolder = fileURLToPath(new URL('../drizzle/', import.meta.url));
    const lock = new Database(`${this.databasePath}.migration-lock`);
    lock.pragma('busy_timeout = 10000');
    let locked = false;
    try {
      lock.exec('BEGIN IMMEDIATE');
      locked = true;
      migrate(drizzle(this.#db, { schema }), { migrationsFolder });
      this.knowledge.migrateLegacyRecords();
      lock.exec('COMMIT');
      locked = false;
    } catch (error) {
      if (locked) lock.exec('ROLLBACK');
      throw error;
    } finally {
      lock.close();
    }
  }

  configureExecutor(raw: unknown): { provider: 'codex-cli'; model: string; enabled: true; consentCategories: string[]; consentVersion: string } {
    const input = configureExecutorInput.parse(raw);
    const categories = [...new Set(input.consentCategories)].sort();
    if (categories.includes('repository-source-files') && !categories.includes('source-reference-metadata')) {
      throw new Error('Repository source-file consent also requires source-reference-metadata consent');
    }
    const version = createHash('sha256').update(JSON.stringify([input.provider, input.model, categories])).digest('hex');
    const previousUpdatedAt = this.#db.prepare('SELECT updated_at FROM executor_settings WHERE id=1').get() as { updated_at?: string } | undefined;
    const updatedAt = new Date(Math.max(Date.now(), previousUpdatedAt?.updated_at ? Date.parse(previousUpdatedAt.updated_at) + 1 : 0)).toISOString();
    const tx = this.#db.transaction(() => {
      this.#db.prepare(`INSERT INTO executor_settings (id, provider, model, consent_categories, enabled, updated_at)
        VALUES (1, ?, ?, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET provider=excluded.provider, model=excluded.model,
        consent_categories=excluded.consent_categories, enabled=1, updated_at=excluded.updated_at`)
        .run(input.provider, input.model, JSON.stringify(categories), updatedAt);
      this.#markConsentStaleJobs(version, 'Provider, model, or data consent changed before execution');
    });
    tx.immediate();
    return { provider: input.provider, model: input.model, enabled: true, consentCategories: categories, consentVersion: version };
  }

  disableExecutor(): { enabled: false } {
    const tx = this.#db.transaction(() => {
      this.#markConsentStaleJobs(null, 'Provider/model consent was disabled; external effects are uncertain');
      const configured = this.#db.prepare('SELECT updated_at FROM executor_settings WHERE id=1').get() as { updated_at?: string } | undefined;
      if (configured) {
        const updatedAt = new Date(Math.max(Date.now(), configured.updated_at ? Date.parse(configured.updated_at) + 1 : 0)).toISOString();
        this.#db.prepare('UPDATE executor_settings SET enabled=0,updated_at=? WHERE id=1').run(updatedAt);
      }
    });
    tx.immediate();
    return { enabled: false };
  }

  #markConsentStaleJobs(currentVersion: string | null, message: string): void {
    const stale = currentVersion === null
      ? this.#db.prepare(`SELECT id FROM extraction_jobs WHERE status IN ('queued','running')`).all() as SqlRow[]
      : this.#db.prepare(`SELECT id FROM extraction_jobs WHERE status IN ('queued','running') AND consent_version <> ?`).all(currentVersion) as SqlRow[];
    const now = timestamp();
    for (const job of stale) {
      this.#db.prepare(`UPDATE extraction_attempts SET status='review-required', finished_at=?, outcome='uncertain', error=? WHERE job_id=? AND status='running'`)
        .run(now, message, job.id);
      this.#db.prepare(`UPDATE extraction_jobs SET status='review-required', last_error=?, updated_at=? WHERE id=? AND status IN ('queued','running')`)
        .run(message, now, job.id);
    }
  }

  executorConfiguration(): { provider: 'codex-cli'; model: string; enabled: true; consentCategories: string[]; consentVersion: string } | null {
    const row = this.#db.prepare('SELECT provider, model, consent_categories FROM executor_settings WHERE id = 1 AND enabled = 1').get() as SqlRow | undefined;
    if (!row || row.provider !== 'codex-cli') return null;
    const categories = JSON.parse(String(row.consent_categories)) as string[];
    const version = createHash('sha256').update(JSON.stringify(['codex-cli', String(row.model), [...categories].sort()])).digest('hex');
    return { provider: 'codex-cli', model: String(row.model), enabled: true, consentCategories: categories, consentVersion: version };
  }

  executorSelection(): { provider: 'codex-cli'; model: string; selectionVersion: string } | null {
    const row = this.#db.prepare('SELECT provider,model FROM executor_settings WHERE id=1 AND enabled=1').get() as SqlRow | undefined;
    if (!row || row.provider !== 'codex-cli') return null;
    const model = String(row.model);
    // This stable identity is persisted with Batch B repository-source grants.
    return { provider: 'codex-cli', model, selectionVersion: createHash('sha256').update(JSON.stringify([row.provider, model])).digest('hex') };
  }

  executorAuthorizationGeneration(): string | null {
    const row = this.#db.prepare('SELECT provider,model,updated_at FROM executor_settings WHERE id=1 AND enabled=1').get() as SqlRow | undefined;
    if (!row || row.provider !== 'codex-cli') return null;
    return createHash('sha256').update(JSON.stringify([row.provider, row.model, row.updated_at])).digest('hex');
  }

  enqueueExtraction(raw: unknown): Record<string, unknown> {
    const input = enqueueExtractionInput.parse(raw);
    const task = this.#db.prepare('SELECT id FROM tasks WHERE id = ? AND project_id = ?').get(input.taskId, input.projectId);
    if (!task) throw new Error(`Unknown task ${input.taskId} in project ${input.projectId}`);
    const checkpoint = this.#db.prepare('SELECT id FROM checkpoints WHERE id = ? AND project_id = ? AND task_id = ?')
      .get(input.checkpointId, input.projectId, input.taskId) as SqlRow | undefined;
    if (!checkpoint) throw new Error(`Unknown checkpoint ${input.checkpointId} in project/task scope`);
    const config = this.executorConfiguration();
    if (!config) throw new Error('Extraction is disabled; explicitly configure provider, model, and data consent first');
    if (!config.consentCategories.includes('checkpoint-text')) throw new Error('Consent must authorize checkpoint text');
    const checkpointContent = this.#db.prepare('SELECT summary, details, coverage, sources FROM checkpoints WHERE id=?').get(input.checkpointId) as SqlRow;
    const selectedSources = config.consentCategories.includes('source-reference-metadata') ? JSON.parse(String(checkpointContent.sources)) as unknown : [];
    const boundedPayload = JSON.stringify({
      summary: redactExtractionText(String(checkpointContent.summary)), details: redactExtractionText(String(checkpointContent.details)),
      coverage: JSON.parse(String(checkpointContent.coverage)) as unknown, sources: selectedSources,
    });
    if (Buffer.byteLength(boundedPayload) > MAX_EXTRACTION_INPUT_BYTES) throw new Error(`Redacted checkpoint exceeds ${MAX_EXTRACTION_INPUT_BYTES} input bytes`);
    const id = `ex_${createHash('sha256').update(`${input.projectId}\0${input.taskId}\0${input.idempotencyKey}`).digest('hex').slice(0, 24)}`;
    const requestHash = createHash('sha256').update(JSON.stringify([input.projectId, input.taskId, input.checkpointId, config.consentVersion])).digest('hex');
    const now = timestamp();
    const insert = this.#db.transaction(() => {
      const existing = this.#db.prepare('SELECT * FROM extraction_jobs WHERE project_id = ? AND task_id = ? AND idempotency_key = ?')
        .get(input.projectId, input.taskId, input.idempotencyKey) as SqlRow | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash) throw new Error('Extraction idempotency key conflicts with a different checkpoint or consent configuration');
        return existing;
      }
      const pendingCount = Number((this.#db.prepare(`SELECT count(*) AS count FROM extraction_jobs WHERE status IN ('queued','running')`).get() as SqlRow).count);
      if (pendingCount >= MAX_QUEUED_EXTRACTION_JOBS) throw new Error(`Extraction queue limit of ${MAX_QUEUED_EXTRACTION_JOBS} pending jobs reached`);
      this.#db.prepare(`INSERT INTO extraction_jobs (id, project_id, task_id, checkpoint_id, idempotency_key, request_hash,
        status, attempt_count, consent_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)`)
        .run(id, input.projectId, input.taskId, input.checkpointId, input.idempotencyKey, requestHash, config.consentVersion, now, now);
      return this.#db.prepare('SELECT * FROM extraction_jobs WHERE id = ?').get(id) as SqlRow;
    });
    return this.#jobRecord(insert.immediate());
  }

  getProjectRoot(projectId: string): string | null {
    const row = this.#db.prepare('SELECT git_root FROM projects WHERE id=?').get(projectId) as SqlRow | undefined;
    return row?.git_root === null || row?.git_root === undefined ? null : String(row.git_root);
  }

  deleteExtractionArtifacts(raw: unknown): { deleted: boolean } {
    const input = inspectExtractionInput.parse(raw);
    const tx = this.#db.transaction(() => {
      const job = this.#db.prepare('SELECT id, status FROM extraction_jobs WHERE id=? AND project_id=? AND task_id=?')
        .get(input.jobId, input.projectId, input.taskId) as SqlRow | undefined;
      if (!job) return { deleted: false };
      if (job.status === 'queued' || job.status === 'running') throw new Error('Cannot delete extraction artifacts while the job is active');
      this.#db.prepare('DELETE FROM extraction_proposals WHERE job_id=?').run(input.jobId);
      return { deleted: true };
    });
    return tx.immediate();
  }

  inspectExtraction(raw: unknown): Record<string, unknown> | null {
    const input = inspectExtractionInput.parse(raw);
    const row = this.#db.prepare('SELECT * FROM extraction_jobs WHERE id = ? AND project_id = ? AND task_id = ?')
      .get(input.jobId, input.projectId, input.taskId) as SqlRow | undefined;
    if (!row) return null;
    const attempts = this.#db.prepare(`SELECT id, status, runner_pid AS runnerPid, runner_active AS runnerActive, input_bytes AS inputBytes, output_bytes AS outputBytes,
      started_at AS startedAt, finished_at AS finishedAt, outcome, error FROM extraction_attempts WHERE job_id = ? ORDER BY started_at, id`).all(input.jobId) as SqlRow[];
    const proposal = this.#db.prepare(`SELECT id, checkpoint_id AS checkpointId, status, payload, created_at AS createdAt
      FROM extraction_proposals WHERE job_id = ?`).get(input.jobId) as SqlRow | undefined;
    return { ...this.#jobRecord(row), attempts, proposal: proposal ? { id: String(proposal.id), checkpointId: String(proposal.checkpointId), status: String(proposal.status), payload: JSON.parse(String(proposal.payload)) as unknown, createdAt: String(proposal.createdAt) } : null };
  }

  claimExtraction(): { job: Record<string, unknown>; attemptId: string; checkpoint: Record<string, unknown> } | null {
    const claim = this.#db.transaction(() => {
      while (true) {
        const row = this.#db.prepare(`SELECT * FROM extraction_jobs WHERE status = 'queued' ORDER BY created_at, id LIMIT 1`).get() as SqlRow | undefined;
        if (!row) return null;
        const attemptCount = Number(row.attempt_count);
        const currentConsent = this.executorConfiguration();
        if (!currentConsent || currentConsent.consentVersion !== row.consent_version || !currentConsent.consentCategories.includes('checkpoint-text')) {
          this.#db.prepare(`UPDATE extraction_jobs SET status='review-required', last_error='Provider/model consent changed or was disabled before execution', updated_at=? WHERE id=?`).run(timestamp(), row.id);
          continue;
        }
        if (attemptCount >= MAX_EXTRACTION_ATTEMPTS) {
          this.#db.prepare(`UPDATE extraction_jobs SET status='review-required', last_error='Explicit retry limit reached', updated_at=? WHERE id=?`).run(timestamp(), row.id);
          continue;
        }
        const checkpointRow = this.#db.prepare('SELECT * FROM checkpoints WHERE id = ? AND project_id = ? AND task_id = ?')
          .get(row.checkpoint_id, row.project_id, row.task_id) as SqlRow | undefined;
        if (!checkpointRow) {
          this.#db.prepare(`UPDATE extraction_jobs SET status='failed', last_error='Originating checkpoint is missing', updated_at=? WHERE id=?`).run(timestamp(), row.id);
          continue;
        }
        const attemptId = `at_${randomUUID()}`;
        this.#db.prepare(`UPDATE extraction_jobs SET status='running', attempt_count=attempt_count+1, updated_at=? WHERE id=? AND status='queued'`).run(timestamp(), row.id);
        this.#db.prepare(`INSERT INTO extraction_attempts (id, job_id, status, started_at) VALUES (?, ?, 'running', ?)`).run(attemptId, row.id, timestamp());
        return { job: this.#jobRecord({ ...row, status: 'running', attempt_count: attemptCount + 1 }), attemptId, checkpoint: this.#checkpointFromRow(checkpointRow) };
      }
    });
    return claim.immediate();
  }

  getExtractionCheckpoint(projectId: string, taskId: string, checkpointId: string): CheckpointRecord {
    const row = this.#db.prepare('SELECT * FROM checkpoints WHERE id=? AND project_id=? AND task_id=?').get(checkpointId, projectId, taskId) as SqlRow | undefined;
    if (!row) throw new Error('Originating checkpoint is missing from the extraction scope');
    return this.#checkpointFromRow(row);
  }

  setAttemptRunner(attemptId: string, pid: number, startTime: string | null): void {
    if (!startTime) throw new Error('Cannot establish executor runner identity; refusing provider execution');
    const result = this.#db.prepare('UPDATE extraction_attempts SET runner_pid = ?, runner_start_time = ?, runner_active=1 WHERE id = ? AND status = \'running\'').run(pid, startTime, attemptId);
    if (result.changes !== 1) throw new Error('Could not persist runner identity for active extraction attempt');
  }

  clearAttemptRunner(attemptId: string): void {
    this.#db.prepare('UPDATE extraction_attempts SET runner_active=0 WHERE id=?').run(attemptId);
  }

  authorizeAttemptInvocation(jobId: string, attemptId: string, consentVersion: string, evidenceManifest: unknown): void {
    const row = this.#db.prepare(`SELECT jobs.status AS job_status, jobs.consent_version AS consent_version,
      attempts.status AS attempt_status, attempts.runner_pid AS runner_pid, attempts.runner_active AS runner_active
      FROM extraction_jobs jobs JOIN extraction_attempts attempts ON attempts.job_id=jobs.id
      WHERE jobs.id=? AND attempts.id=?`).get(jobId, attemptId) as SqlRow | undefined;
    const config = this.executorConfiguration();
    if (!row || row.job_status !== 'running' || row.attempt_status !== 'running' || row.runner_active !== 1 ||
        Number(row.runner_pid) !== process.pid || row.consent_version !== consentVersion || !config || config.consentVersion !== consentVersion) {
      throw new Error('Extraction attempt, runner identity, or provider consent is no longer authorized');
    }
    this.#db.prepare(`UPDATE extraction_attempts SET evidence_manifest=? WHERE id=? AND job_id=? AND status='running' AND runner_active=1`)
      .run(JSON.stringify(evidenceManifest), attemptId, jobId);
  }

  runnerIdentityMatches(attemptId: string, pid: number): boolean {
    const row = this.#db.prepare(`SELECT runner_pid, runner_active, status FROM extraction_attempts WHERE id=?`).get(attemptId) as SqlRow | undefined;
    return Boolean(row && Number(row.runner_pid) === pid && row.runner_active === 1 && row.status === 'running');
  }

  recordProviderSpawn(jobId: string, attemptId: string): void {
    const result = this.#db.prepare(`UPDATE extraction_attempts SET provider_started_at=? WHERE id=? AND job_id=? AND status='running' AND runner_active=1
      AND EXISTS (SELECT 1 FROM extraction_jobs WHERE id=? AND status='running' AND consent_version=?)`).run(timestamp(), attemptId, jobId, jobId,
      this.executorConfiguration()?.consentVersion ?? 'disabled');
    if (result.changes !== 1) throw new Error('Provider invocation lost its attempt or consent authorization during spawn');
  }

  completeExtraction(jobId: string, attemptId: string, raw: unknown): void {
    const proposal = extractionProposalSchema.parse(raw);
    const tx = this.#db.transaction(() => {
      const job = this.#db.prepare('SELECT * FROM extraction_jobs WHERE id=? AND status=\'running\'').get(jobId) as SqlRow | undefined;
      const attempt = this.#db.prepare(`SELECT evidence_manifest FROM extraction_attempts WHERE id=? AND job_id=? AND status='running' AND runner_active=1`).get(attemptId, jobId) as SqlRow | undefined;
      if (!job || !attempt) throw new Error('Exact extraction attempt is not active; refusing a stale proposal commit');
      if (proposal.checkpointId !== job.checkpoint_id) throw new Error('Proposal checkpoint does not match originating checkpoint');
      const manifest = z.array(z.object({ reference: z.string(), contentIncluded: z.boolean(), sha256: z.string().nullable() })).parse(JSON.parse(String(attempt.evidence_manifest ?? '[]')));
      const allowedRefs = new Map(manifest.map((source) => [source.reference, source]));
      for (const claim of proposal.claims) {
        const references = claim.sourceReferences.map((ref) => {
          const source = allowedRefs.get(ref);
          if (!source) throw new Error(`Source reference was not supplied to this attempt: ${ref}`);
          return source;
        });
        if (claim.epistemicStatus === 'observed' && (references.length === 0 || references.some((source) => !source.contentIncluded))) {
          throw new Error('Observed claims require source content included in this attempt');
        }
        if ((references.length === 0 || references.some((source) => !source.contentIncluded)) && !claim.uncertainty) {
          throw new Error('Reference-free or metadata-only claims require claim-level uncertainty');
        }
      }
      const id = `prop_${createHash('sha256').update(jobId).digest('hex').slice(0, 24)}`;
      this.#db.prepare(`INSERT INTO extraction_proposals (id, project_id, task_id, job_id, checkpoint_id, status, payload, created_at)
        VALUES (?, ?, ?, ?, ?, 'proposed-unverified', ?, ?)`).run(id, job.project_id, job.task_id, jobId, job.checkpoint_id, JSON.stringify(proposal), timestamp());
      const attemptUpdate = this.#db.prepare(`UPDATE extraction_attempts SET status='completed', finished_at=?, outcome='proposal' WHERE id=? AND job_id=? AND status='running'`).run(timestamp(), attemptId, jobId);
      const jobUpdate = this.#db.prepare(`UPDATE extraction_jobs SET status='completed', updated_at=? WHERE id=? AND status='running'`).run(timestamp(), jobId);
      if (attemptUpdate.changes !== 1 || jobUpdate.changes !== 1) throw new Error('Exact attempt/job terminal transition was lost; proposal transaction rolled back');
    });
    tx.immediate();
  }

  failExtraction(jobId: string, attemptId: string, error: string, reviewRequired = false): void {
    const message = redactDiagnostic(error).slice(0, 1_000);
    const status = reviewRequired ? 'review-required' : 'failed';
    const tx = this.#db.transaction(() => {
      const current = this.#db.prepare(`SELECT jobs.status AS job_status, attempts.status AS attempt_status FROM extraction_jobs jobs
        JOIN extraction_attempts attempts ON attempts.job_id=jobs.id WHERE jobs.id=? AND attempts.id=?`).get(jobId, attemptId) as SqlRow | undefined;
      if (!current) throw new Error('Exact extraction attempt does not exist');
      if (current.job_status === 'review-required' && current.attempt_status === 'review-required') return;
      if (current.job_status !== 'running' || current.attempt_status !== 'running') throw new Error('Stale extraction attempt cannot change terminal job state');
      const attemptUpdate = this.#db.prepare(`UPDATE extraction_attempts SET status=?, finished_at=?, outcome=?, error=? WHERE id=? AND job_id=? AND status='running'`)
        .run(status, timestamp(), reviewRequired ? 'uncertain' : 'failure', message, attemptId, jobId);
      const jobUpdate = this.#db.prepare(`UPDATE extraction_jobs SET status=?, last_error=?, updated_at=? WHERE id=? AND status='running'`)
        .run(status, message, timestamp(), jobId);
      if (attemptUpdate.changes !== 1 || jobUpdate.changes !== 1) throw new Error('Exact attempt/job terminal transition was lost');
    });
    tx.immediate();
  }

  terminateOrphanRunner(pid: number, startTime: string | null): void {
    if (!startTime) throw new Error('Persisted executor runner has no start identity; refusing recovery');
    terminateProcessGroup(pid, startTime);
  }

  cleanupAttemptArtifacts(attemptId: string): void {
    removeExtractionTree(join(this.dataRoot, `.memories-extraction-${attemptId}`));
  }

  recoverExtractionJobs(): void {
    const tx = this.#db.transaction(() => {
      const running = this.#db.prepare(`SELECT id, job_id, status, runner_active FROM extraction_attempts WHERE status='running' OR runner_active=1`).all() as SqlRow[];
      for (const attempt of running) {
        removeExtractionTree(join(this.dataRoot, `.memories-extraction-${String(attempt.id)}`));
        if (attempt.status === 'running') {
          this.#db.prepare(`UPDATE extraction_attempts SET status='review-required', finished_at=?, outcome='uncertain', error='Core stopped while external effects were uncertain', runner_active=0 WHERE id=? AND status='running'`).run(timestamp(), attempt.id);
          this.#db.prepare(`UPDATE extraction_jobs SET status='review-required', last_error='Core stopped while external effects were uncertain', updated_at=? WHERE id=? AND status='running'`).run(timestamp(), attempt.job_id);
        } else this.#db.prepare('UPDATE extraction_attempts SET runner_active=0 WHERE id=?').run(attempt.id);
      }
    });
    tx.immediate();
  }

  retryExtraction(raw: unknown): Record<string, unknown> {
    const input = retryExtractionInput.parse(raw);
    const tx = this.#db.transaction(() => {
      const row = this.#db.prepare(`SELECT * FROM extraction_jobs WHERE id=? AND project_id=? AND task_id=?`)
        .get(input.jobId, input.projectId, input.taskId) as SqlRow | undefined;
      if (!row) throw new Error('Extraction job not found in project/task scope');
      if (row.status !== 'failed' && row.status !== 'review-required') throw new Error('Only failed or review-required jobs can be explicitly retried');
      if (Number(row.attempt_count) >= MAX_EXTRACTION_ATTEMPTS) throw new Error('Extraction retry limit reached; inspect and create a new reviewed request if appropriate');
      const config = this.executorConfiguration();
      if (!config || config.consentVersion !== row.consent_version) throw new Error('Provider/model consent is disabled or changed; explicitly reconfigure and enqueue a new request');
      const pendingCount = Number((this.#db.prepare(`SELECT count(*) AS count FROM extraction_jobs WHERE status IN ('queued','running')`).get() as SqlRow).count);
      if (pendingCount >= MAX_QUEUED_EXTRACTION_JOBS) throw new Error(`Extraction queue limit of ${MAX_QUEUED_EXTRACTION_JOBS} pending jobs reached`);
      this.#db.prepare(`UPDATE extraction_jobs SET status='queued', last_error=NULL, updated_at=? WHERE id=? AND status IN ('failed','review-required')`).run(timestamp(), input.jobId);
      return this.#db.prepare('SELECT * FROM extraction_jobs WHERE id=?').get(input.jobId) as SqlRow;
    });
    return this.#jobRecord(tx.immediate());
  }

  queuedExtractionExists(): boolean { return Boolean(this.#db.prepare(`SELECT id FROM extraction_jobs WHERE status='queued' LIMIT 1`).get()); }

  pendingAttemptPids(): Array<{ pid: number; startTime: string | null }> {
    return (this.#db.prepare(`SELECT runner_pid, runner_start_time FROM extraction_attempts WHERE runner_active=1 AND runner_pid IS NOT NULL`).all() as SqlRow[])
      .map((row) => ({ pid: Number(row.runner_pid), startTime: row.runner_start_time === null ? null : String(row.runner_start_time) }))
      .filter((runner) => Number.isInteger(runner.pid) && runner.pid > 1);
  }

  recordAttemptBytes(attemptId: string, inputBytes: number, outputBytes: number): void {
    this.#db.prepare('UPDATE extraction_attempts SET input_bytes=?, output_bytes=? WHERE id=?').run(inputBytes, outputBytes, attemptId);
  }

  #jobRecord(row: SqlRow): Record<string, unknown> {
    return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), checkpointId: String(row.checkpoint_id), status: String(row.status), attemptCount: Number(row.attempt_count), createdAt: String(row.created_at), updatedAt: String(row.updated_at), ...(row.last_error ? { error: String(row.last_error) } : {}) };
  }

  registerProject(raw: unknown): ProjectRecord {
    const input = registerProjectInput.parse(raw);
    let gitRoot = input.gitRoot ?? null;
    let gitIdentity: string | null = null;
    if (gitRoot) {
      try {
        const inspected = inspectRepositoryPath(gitRoot);
        gitRoot = inspected.gitRoot;
        gitIdentity = repositoryIdentity(gitRoot);
      } catch { /* Preserve legacy non-path root hints without claiming Git identity. */ }
    }
    const existing = this.#db.prepare('SELECT * FROM projects WHERE id = ?').get(input.id) as SqlRow | undefined;
    if (existing) {
      if (existing.archived_at !== null) throw new Error(`Project ID ${input.id} is archived; restore it before reusing this registration.`);
      let sameRoot = existing.git_root === gitRoot;
      if (!sameRoot && existing.git_root && gitRoot) {
        try {
          const existingRoot = inspectRepositoryPath(String(existing.git_root)).gitRoot;
          sameRoot = existingRoot === gitRoot || hasSameGitIdentity(existingRoot, gitRoot);
        } catch { sameRoot = false; }
      }
      if (existing.name !== input.name || !sameRoot) throw new Error(`Project ID ${input.id} already exists with different registration data`);
      return this.#projectFromRow(existing);
    }
    const roots = gitRoot ? this.#db.prepare('SELECT id,git_root FROM projects WHERE git_root IS NOT NULL').all() as SqlRow[] : [];
    const rootMatch = roots.find((row) => {
      try {
        const existingRoot = inspectRepositoryPath(String(row.git_root)).gitRoot;
        return existingRoot === gitRoot || hasSameGitIdentity(existingRoot, gitRoot!);
      }
      catch { return row.git_root === gitRoot; }
    });
    if (rootMatch) throw new Error(`Git root is already associated with project ID ${String(rootMatch.id)}; use that project ID to reuse it`);
    this.#db.prepare(`INSERT INTO projects (id, name, git_root, created_at, git_identity) VALUES (?, ?, ?, ?, ?)`)
      .run(input.id, input.name, gitRoot, timestamp(), gitIdentity);
    return this.#projectFromRow(this.#db.prepare('SELECT * FROM projects WHERE id=?').get(input.id) as SqlRow);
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
    this.#validateCheckpointLifecycle(input);
    return this.#persistCheckpoint(input);
  }

  #validateCheckpointLifecycle(input: SaveCheckpoint): void {
    if (!input.sessionId) return;
    const project = this.#db.prepare('SELECT archived_at,lifecycle_version FROM projects WHERE id=?').get(input.projectId) as SqlRow | undefined;
    if (!project || project.archived_at !== null) throw new Error('Project is archived or unavailable; restore it before saving.');
    const generation = Number(project.lifecycle_version);
    if (generation === 0 && input.lifecycleVersion === undefined) return;
    if (input.lifecycleVersion !== generation) throw new Error('A fresh task briefing is required after a project lifecycle change. Include its lifecycleVersion when saving this session checkpoint.');
    const association = this.#db.prepare('SELECT project_id,task_id,session_agent,workspace FROM session_associations WHERE session_id=?').get(input.sessionId) as SqlRow | undefined;
    if (!association || association.project_id !== input.projectId || association.task_id !== input.taskId || association.session_agent !== input.sessionAgent || association.workspace !== input.workspace) {
      throw new Error(`Session ${input.sessionId} is not actively associated with this project, task, harness, and workspace`);
    }
  }

  updateCheckpoint(raw: unknown): CheckpointRecord {
    const input = updateCheckpointInput.parse(raw);
    const update = this.#db.transaction(() => {
      const project = this.#db.prepare('SELECT archived_at,lifecycle_version FROM projects WHERE id=?').get(input.projectId) as SqlRow | undefined;
      if (!project || project.archived_at !== null) throw new Error('Project is archived or unavailable; restore it before saving.');
      const prior = this.#db.prepare('SELECT * FROM checkpoints WHERE project_id = ? AND task_id = ? AND dedupe_key = ?')
        .get(input.projectId, input.taskId, input.dedupeKey) as SqlRow | undefined;
      // Idempotent retry returns the original record, even if the session has since switched tasks.
      if (prior) {
        if (prior.session_id !== input.sessionId || prior.session_agent !== input.sessionAgent || prior.workspace !== input.workspace) {
          throw new Error('Checkpoint dedupe key is already in use with different session attribution');
        }
        return this.#checkpointFromRow(prior);
      }
      if (input.sessionId && (Number(project.lifecycle_version) > 0 || input.lifecycleVersion !== undefined) && input.lifecycleVersion !== Number(project.lifecycle_version)) {
        throw new Error('Capture work was staged before a project lifecycle change and is stale. Refresh the task briefing and retry.');
      }
      const active = this.#db.prepare(`SELECT project_id, task_id, session_agent, workspace FROM session_associations
        WHERE session_id = ?`).get(input.sessionId) as SqlRow | undefined;
      if (!active || active.project_id !== input.projectId || active.task_id !== input.taskId ||
          active.session_agent !== input.sessionAgent || active.workspace !== input.workspace) {
        throw new Error(`Session ${input.sessionId} is not actively associated with this project, task, harness, and workspace`);
      }
      return this.#persistCheckpoint(input);
    });
    return update.immediate();
  }

  #persistCheckpoint(input: SaveCheckpoint): CheckpointRecord {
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
    const associate = this.#db.transaction(() => {
      const prior = this.#db.prepare('SELECT project_id, task_id, session_agent FROM session_associations WHERE session_id = ?')
        .get(input.sessionId) as SqlRow | undefined;
      if (prior && prior.session_agent !== input.sessionAgent) {
        throw new Error(`Session ID ${input.sessionId} is already in use by harness ${String(prior.session_agent)}`);
      }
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
    });
    return associate.immediate();
  }

  loadTask(raw: unknown): TaskPacket | null {
    const input = loadTaskInput.parse(raw);
    const taskRow = this.#db.prepare('SELECT * FROM tasks WHERE id = ? AND project_id = ?').get(input.taskId, input.projectId) as SqlRow | undefined;
    if (!taskRow) return null;
    const checkpointRows = this.#db.prepare(`SELECT * FROM checkpoints WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC, id LIMIT 20`)
      .all(input.projectId, input.taskId) as SqlRow[];
    const checkpointTotal = Number((this.#db.prepare('SELECT count(*) AS count FROM checkpoints WHERE project_id = ? AND task_id = ?')
      .get(input.projectId, input.taskId) as SqlRow).count);
    return {
      projectId: input.projectId,
      task: this.#taskFromRow(taskRow),
      checkpoints: checkpointRows.map((row) => this.#checkpointFromRow(row)),
      omittedCheckpointCount: Math.max(0, checkpointTotal - checkpointRows.length),
      truncated: checkpointTotal > checkpointRows.length,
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
    const checkpoints: BriefingCheckpoint[] = [];
    let used = 2; // JSON array brackets
    let truncated = false;
    for (let index = 0; index < rows.length; index += 1) {
      const record = this.#checkpointFromRow(rows[index]!);
      const remaining = MAX_BRIEFING_CHECKPOINT_BYTES - used - (index === 0 ? 0 : 1);
      const briefingRecord = index === 0
        ? this.#projectLatestCheckpoint(record, remaining)
        : this.#fullBriefingCheckpoint(record, remaining);
      if (!briefingRecord) { truncated = true; break; }
      checkpoints.push(briefingRecord);
      if (briefingRecord.metadataTruncated || briefingRecord.detailsTruncated || briefingRecord.sourcesOmitted) truncated = true;
      const size = Buffer.byteLength(JSON.stringify(briefingRecord));
      used += size + (index === 0 ? 0 : 1);
    }
    return {
      projectId: input.projectId,
      lifecycleVersion: Number((this.#db.prepare('SELECT lifecycle_version FROM projects WHERE id=?').get(input.projectId) as SqlRow).lifecycle_version),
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

  #fullBriefingCheckpoint(record: CheckpointRecord, budget: number): BriefingCheckpoint | undefined {
    const complete: BriefingCheckpoint = { ...record, detailsTruncated: false, sourcesOmitted: false, omittedSourceCount: 0 };
    return Buffer.byteLength(JSON.stringify(complete)) <= budget ? complete : undefined;
  }

  #projectLatestCheckpoint(record: CheckpointRecord, budget: number): BriefingCheckpoint {
    const complete = this.#fullBriefingCheckpoint(record, budget);
    if (complete) return complete;

    let withoutSources: BriefingCheckpoint = {
      ...record,
      sources: [],
      detailsTruncated: false,
      sourcesOmitted: record.sources.length > 0,
      omittedSourceCount: record.sources.length,
    };
    if (Buffer.byteLength(JSON.stringify(withoutSources)) <= budget) return withoutSources;

    const codepoints = Array.from(record.details);
    const marker = (omitted: number) => `\n[… ${omitted} detail characters omitted …]\n`;
    const projectDetails = (keep: number): BriefingCheckpoint => {
      const prefix = Math.ceil(keep * 0.65);
      const suffix = keep - prefix;
      const omitted = Math.max(0, codepoints.length - keep);
      const details = keep >= codepoints.length
        ? record.details
        : `${codepoints.slice(0, prefix).join('')}${marker(omitted)}${suffix ? codepoints.slice(-suffix).join('') : ''}`;
      return { ...withoutSources, details, detailsTruncated: omitted > 0 };
    };
    if (Buffer.byteLength(JSON.stringify(projectDetails(0))) > budget) {
      // Bound variable metadata while keeping IDs, coverage status, and harness intact.
      const excerpt = (value: string) => Array.from(value).slice(0, 512).join('');
      withoutSources = {
        ...withoutSources,
        summary: excerpt(record.summary),
        workspace: excerpt(record.workspace),
        coverage: { ...record.coverage, notes: excerpt(record.coverage.notes) },
        metadataTruncated: true,
      };
    }
    let low = 0;
    let high = codepoints.length;
    let best = projectDetails(0);
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = projectDetails(middle);
      if (Buffer.byteLength(JSON.stringify(candidate)) <= budget) {
        best = candidate;
        low = middle + 1;
      } else high = middle - 1;
    }
    if (Buffer.byteLength(JSON.stringify(best)) > budget) {
      throw new Error('Latest checkpoint projection exceeds the briefing byte budget');
    }
    return best;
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
