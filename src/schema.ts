import { foreignKey, index, integer, sqliteTable, text, uniqueIndex, check } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  gitRoot: text('git_root'),
  createdAt: text('created_at').notNull(),
  archivedAt: text('archived_at'),
  gitIdentity: text('git_identity'),
  lifecycleVersion: integer('lifecycle_version').notNull().default(0),
}, (table) => [uniqueIndex('projects_git_root_unique').on(table.gitRoot)]);

export const tasks = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  objective: text('objective').notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => [
  uniqueIndex('tasks_project_objective_unique').on(table.projectId, table.objective),
  uniqueIndex('tasks_project_id_id_unique').on(table.projectId, table.id),
  index('tasks_project_id_index').on(table.projectId),
]);

export const checkpoints = sqliteTable('checkpoints', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  taskId: text('task_id').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  status: text('status', { enum: ['saved'] }).notNull().default('saved'),
  summary: text('summary').notNull(),
  details: text('details').notNull(),
  sessionAgent: text('session_agent').notNull(),
  sessionId: text('session_id'),
  workspace: text('workspace').notNull(),
  coverage: text('coverage').notNull().default('{"status":"unknown","notes":"Migration backfill; coverage was not recorded."}'),
  sources: text('sources').notNull().default('[]'),
  createdAt: text('created_at').notNull(),
}, (table) => [
  uniqueIndex('checkpoints_scope_dedupe_unique').on(table.projectId, table.taskId, table.dedupeKey),
  uniqueIndex('checkpoints_scope_id_unique').on(table.projectId, table.taskId, table.id),
  index('checkpoints_scope_created_index').on(table.projectId, table.taskId, table.createdAt),
  foreignKey({ columns: [table.projectId, table.taskId], foreignColumns: [tasks.projectId, tasks.id], name: 'checkpoints_task_project_fk' }).onDelete('cascade'),
]);

export const sessionAssociations = sqliteTable('session_associations', {
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').primaryKey(),
  sessionAgent: text('session_agent').notNull(),
  workspace: text('workspace').notNull(),
  taskId: text('task_id').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => [
  foreignKey({ columns: [table.projectId, table.taskId], foreignColumns: [tasks.projectId, tasks.id], name: 'session_associations_task_project_fk' }).onDelete('cascade'),
  index('session_associations_scope_task_index').on(table.projectId, table.taskId),
]);

export const extractionJobs = sqliteTable('extraction_jobs', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  taskId: text('task_id').notNull(),
  checkpointId: text('checkpoint_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  requestHash: text('request_hash').notNull(),
  status: text('status', { enum: ['queued', 'running', 'completed', 'failed', 'review-required'] }).notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  consentVersion: text('consent_version'),
  lastError: text('last_error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => [
  uniqueIndex('extraction_jobs_scope_key_unique').on(table.projectId, table.taskId, table.idempotencyKey),
  uniqueIndex('extraction_jobs_scope_id_unique').on(table.projectId, table.taskId, table.id),
  index('extraction_jobs_status_created_index').on(table.status, table.createdAt),
  foreignKey({ columns: [table.projectId, table.taskId], foreignColumns: [tasks.projectId, tasks.id], name: 'extraction_jobs_task_project_fk' }).onDelete('cascade'),
  foreignKey({ columns: [table.projectId, table.taskId, table.checkpointId], foreignColumns: [checkpoints.projectId, checkpoints.taskId, checkpoints.id], name: 'extraction_jobs_checkpoint_scope_fk' }).onDelete('cascade'),
  check('extraction_jobs_status_check', sql`${table.status} IN ('queued','running','completed','failed','review-required')`),
  check('extraction_jobs_attempt_count_check', sql`${table.attemptCount} >= 0 AND ${table.attemptCount} <= 3`),
]);

export const extractionAttempts = sqliteTable('extraction_attempts', {
  id: text('id').primaryKey(),
  jobId: text('job_id').notNull().references(() => extractionJobs.id, { onDelete: 'cascade' }),
  status: text('status', { enum: ['running', 'completed', 'failed', 'review-required'] }).notNull(),
  runnerPid: integer('runner_pid'),
  runnerStartTime: text('runner_start_time'),
  runnerActive: integer('runner_active', { mode: 'boolean' }).notNull().default(false),
  providerStartedAt: text('provider_started_at'),
  inputBytes: integer('input_bytes'),
  outputBytes: integer('output_bytes'),
  evidenceManifest: text('evidence_manifest'),
  startedAt: text('started_at').notNull(),
  finishedAt: text('finished_at'),
  outcome: text('outcome'),
  error: text('error'),
}, (table) => [
  index('extraction_attempts_job_started_index').on(table.jobId, table.startedAt),
  check('extraction_attempts_status_check', sql`${table.status} IN ('running','completed','failed','review-required')`),
]);

export const extractionProposals = sqliteTable('extraction_proposals', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  taskId: text('task_id').notNull(),
  jobId: text('job_id').notNull().references(() => extractionJobs.id, { onDelete: 'cascade' }),
  checkpointId: text('checkpoint_id').notNull(),
  status: text('status', { enum: ['proposed-unverified'] }).notNull().default('proposed-unverified'),
  payload: text('payload').notNull(),
  createdAt: text('created_at').notNull(),
}, (table) => [
  uniqueIndex('extraction_proposals_job_unique').on(table.jobId),
  index('extraction_proposals_project_recent').on(table.projectId, sql`${table.createdAt} DESC`, table.id),
  foreignKey({ columns: [table.projectId, table.taskId], foreignColumns: [tasks.projectId, tasks.id], name: 'extraction_proposals_task_project_fk' }).onDelete('cascade'),
  foreignKey({ columns: [table.projectId, table.taskId, table.checkpointId], foreignColumns: [checkpoints.projectId, checkpoints.taskId, checkpoints.id], name: 'extraction_proposals_checkpoint_scope_fk' }).onDelete('cascade'),
  check('extraction_proposals_status_check', sql`${table.status} = 'proposed-unverified'`),
]);

export const executorSettings = sqliteTable('executor_settings', {
  id: integer('id').primaryKey(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  consentCategories: text('consent_categories').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const knowledgeProjects = sqliteTable('knowledge_projects', {
  projectId: text('project_id').primaryKey().notNull().references(() => projects.id, { onDelete: 'cascade' }),
  branch: text('branch').notNull(),
  revision: integer('revision').notNull().default(1),
  verifiedBranch: text('verified_branch'),
  verifiedCommit: text('verified_commit'),
  verifiedJob: text('verified_job'),
});

export const knowledgeSections = sqliteTable('knowledge_sections', {
  projectId: text('project_id').notNull().references(() => knowledgeProjects.projectId, { onDelete: 'cascade' }),
  id: text('id').notNull(),
  documentKey: text('document_key'),
  title: text('title'),
  parentId: text('parent_id'),
  sourcePaths: text('source_paths'),
  category: text('category').notNull(),
  markdown: text('markdown').notNull(),
  citation: text('citation').notNull(),
  reviewEvidence: text('review_evidence'),
}, (table) => [
  uniqueIndex('knowledge_section_scope').on(table.projectId, table.id),
  uniqueIndex('knowledge_document_key_scope').on(table.projectId, table.documentKey),
]);

export const knowledgeInventory = sqliteTable('knowledge_inventory', {
  projectId: text('project_id').notNull().references(() => knowledgeProjects.projectId, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  blob: text('blob').notNull(),
  category: text('category').notNull(),
  markdown: text('markdown').notNull(),
  citation: text('citation').notNull(),
}, (table) => [uniqueIndex('knowledge_inventory_scope').on(table.projectId, table.path)]);

export const refreshJobs = sqliteTable('refresh_jobs', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull().references(() => knowledgeProjects.projectId, { onDelete: 'cascade' }),
  branch: text('branch').notNull(),
  revision: integer('revision').notNull(),
  commit: text('commit_id'),
  baseJob: text('base_job'),
  providerConsent: text('provider_consent'),
  providerProposal: text('provider_proposal'),
  sourceScope: text('source_scope'),
  status: text('status').notNull(),
  attempts: integer('attempts').notNull().default(0),
  snapshot: text('snapshot'),
  error: text('error'),
  createdAt: text('created_at').notNull(),
}, (table) => [index('refresh_jobs_queue').on(table.status, table.createdAt)]);

export const knowledgeReviews = sqliteTable('knowledge_reviews', {
  id: text('id').primaryKey().references(() => refreshJobs.id, { onDelete: 'cascade' }),
  reason: text('reason').notNull(),
  resolution: text('resolution'),
  rationale: text('rationale'),
  reviewer: text('reviewer'),
  resolvedAt: text('resolved_at'),
});

export const knowledgeChanges = sqliteTable('knowledge_changes', {
  jobId: text('job_id').notNull().references(() => refreshJobs.id, { onDelete: 'cascade' }),
  sectionId: text('section_id').notNull(),
  previousCitation: text('previous_citation').notNull(),
  nextCitation: text('next_citation'),
  rationale: text('rationale').notNull(),
}, (table) => [uniqueIndex('knowledge_change_scope').on(table.jobId, table.sectionId)]);

export const refreshAttempts = sqliteTable('refresh_attempts', {
  jobId: text('job_id').notNull().references(() => refreshJobs.id, { onDelete: 'cascade' }),
  ordinal: integer('ordinal').notNull(),
  status: text('status').notNull(),
  startedAt: text('started_at').notNull(),
  finishedAt: text('finished_at'),
  error: text('error'),
  runnerId: text('runner_id'),
  runnerPid: integer('runner_pid'),
  runnerStartTime: text('runner_start_time'),
  runnerActive: integer('runner_active').notNull().default(0),
  manifest: text('manifest'),
  providerStartedAt: text('provider_started_at'),
  inputBytes: integer('input_bytes'),
  outputBytes: integer('output_bytes'),
}, (table) => [
  uniqueIndex('refresh_runner_id').on(table.runnerId),
  uniqueIndex('refresh_attempt_scope').on(table.jobId, table.ordinal),
  check('refresh_attempt_ordinal_check', sql`${table.ordinal} BETWEEN 1 AND 3`),
  check('refresh_attempt_status_check', sql`${table.status} IN ('running','completed','failed','review-required')`),
]);

export const refreshProviderSettings = sqliteTable('refresh_provider_settings', {
  projectId: text('project_id').primaryKey().notNull().references(() => knowledgeProjects.projectId, { onDelete: 'cascade' }),
  model: text('model').notNull(),
  categories: text('categories').notNull(),
  version: text('version').notNull(),
  selectionVersion: text('selection_version'),
});
