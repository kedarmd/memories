import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import test from 'node:test';
import { MemoriesStore, redactExtractionText } from '../src/storage.ts';
import { buildExtractionInput } from '../src/executor.ts';

const project = (id: string, gitRoot: string) => ({ id, name: id, gitRoot });
const checkpoint = (projectId: string, taskId: string, key = 'checkpoint-one') => ({
  projectId, taskId, dedupeKey: key, summary: 'Partial benchmark run; formula correction pending validation.',
  details: 'Run A reported AO=19.3. Run B reported AO=18.9. Neither value is verified.',
  sessionAgent: 'synthetic-fixture', sessionId: `session-${taskId}`, workspace: '/fixture',
  coverage: { status: 'partial' as const, notes: 'Render validation is still pending.' },
  sources: [{ reference: 'src/fixture.ts', kind: 'file' as const, note: 'synthetic source reference' }],
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'memories-extraction-queue-'));
  const store = new MemoriesStore(root);
  store.registerProject(project('project-a', '/synthetic/project-a'));
  store.registerProject(project('project-b', '/synthetic/project-b'));
  store.createTask({ projectId: 'project-a', id: 'task-a', objective: 'Synthetic fixture A' });
  store.createTask({ projectId: 'project-b', id: 'task-b', objective: 'Synthetic fixture B' });
  const a = store.saveCheckpoint(checkpoint('project-a', 'task-a'));
  const b = store.saveCheckpoint(checkpoint('project-b', 'task-b'));
  return { root, store, a, b };
}

function proposal(checkpointId: string) {
  return {
    checkpointId, status: 'proposed-unverified',
    claims: [
      { kind: 'candidate-claim', text: 'Run A reported AO=19.3.', epistemicStatus: 'reported', sourceReferences: ['src/fixture.ts'] },
      { kind: 'candidate-claim', text: 'Run B reported AO=18.9.', epistemicStatus: 'reported', sourceReferences: ['src/fixture.ts'] },
      { kind: 'uncertainty', text: 'The competing values and unvalidated correction remain unresolved.', epistemicStatus: 'pending-validation', sourceReferences: [] },
    ],
    uncertainties: ['No formula correction or render output has been validated.'],
  };
}

test('default deny, scoped durable enqueue, scoped inspection, and consented proposal status', () => {
  const { root, store, a, b } = setup();
  try {
    assert.equal(store.executorConfiguration(), null);
    assert.throws(() => store.enqueueExtraction({ projectId: 'project-a', taskId: 'task-a', checkpointId: a.id, idempotencyKey: 'job-key' }), /disabled/);
    store.configureExecutor({ provider: 'codex-cli', model: 'synthetic-model', consentCategories: ['checkpoint-text', 'source-reference-metadata', 'repository-source-files'], enabled: true });
    const request = { projectId: 'project-a', taskId: 'task-a', checkpointId: a.id, idempotencyKey: 'job-key' };
    const first = store.enqueueExtraction(request);
    assert.equal(first.status, 'queued');
    assert.deepEqual(store.enqueueExtraction(request), first);
    assert.throws(() => store.enqueueExtraction({ ...request, checkpointId: b.id }), /Unknown checkpoint/);
    assert.equal(store.inspectExtraction({ projectId: 'project-b', taskId: 'task-b', jobId: first.id }), null);
    const claimed = store.claimExtraction()!;
    assert.equal(claimed.job.status, 'running');
    assert.equal(claimed.checkpoint.id, a.id);
    store.recordAttemptBytes(claimed.attemptId, 320, 240);
    store.completeExtraction(String(first.id), claimed.attemptId, proposal(a.id));
    const inspected = store.inspectExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(first.id) })!;
    assert.equal(inspected.status, 'completed');
    assert.equal((inspected.proposal as { status: string }).status, 'proposed-unverified');
    assert.equal((inspected.proposal as { checkpointId: string }).checkpointId, a.id);
    assert.equal(store.loadTask({ projectId: 'project-a', taskId: 'task-a' })?.checkpoints[0]?.status, 'saved');
    assert.deepEqual(store.deleteExtractionArtifacts({ projectId: 'project-a', taskId: 'task-a', jobId: String(first.id) }), { deleted: true });
    assert.equal((store.inspectExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(first.id) })?.proposal), null);
    store.close();
    const reopened = new MemoriesStore(root);
    assert.equal(reopened.inspectExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(first.id) })?.status, 'completed');
    reopened.close();
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('idempotency conflicts, unsupported refs, review recovery, and explicit consent-aware retry', () => {
  const { root, store, a } = setup();
  try {
    store.configureExecutor({ provider: 'codex-cli', model: 'synthetic-model', consentCategories: ['checkpoint-text', 'repository-source-files'], enabled: true });
    const request = { projectId: 'project-a', taskId: 'task-a', checkpointId: a.id, idempotencyKey: 'same-key' };
    const job = store.enqueueExtraction(request);
    assert.throws(() => store.enqueueExtraction({ ...request, idempotencyKey: 'same-key', checkpointId: 'other-checkpoint' }), /Unknown checkpoint/);
    const claim = store.claimExtraction()!;
    assert.throws(() => store.completeExtraction(String(job.id), claim.attemptId, {
      ...proposal(a.id), claims: [{ kind: 'candidate-claim', text: 'unsupported', epistemicStatus: 'observed', sourceReferences: [] }], uncertainties: [],
    }), /explicit uncertainty/);
    assert.throws(() => store.completeExtraction(String(job.id), claim.attemptId, {
      ...proposal(a.id), claims: [{ kind: 'candidate-claim', text: 'fabricated', epistemicStatus: 'observed', sourceReferences: ['src/not-in-checkpoint.ts'] }],
    }), /Unsupported source reference/);
    store.failExtraction(String(job.id), claim.attemptId, 'structured output rejected');
    assert.equal(store.inspectExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(job.id) })?.status, 'failed');
    assert.equal(store.retryExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(job.id) }).status, 'queued');
    const retry = store.claimExtraction()!;
    store.recoverExtractionJobs();
    assert.equal(store.inspectExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(job.id) })?.status, 'review-required');
    assert.equal((store.inspectExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(job.id) })?.attempts as Array<{ status: string }>)[1]?.status, 'review-required');
    assert.equal(store.retryExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(job.id) }).status, 'queued');
    store.disableExecutor();
    assert.equal(store.claimExtraction(), null);
    assert.throws(() => store.retryExtraction({ projectId: 'project-a', taskId: 'task-a', jobId: String(job.id) }), /consent is disabled or changed/);
    const db = new Database(join(root, 'memories.sqlite'));
    assert.throws(() => db.prepare(`UPDATE extraction_jobs SET status='verified' WHERE id=?`).run(job.id), /CHECK constraint failed/);
    db.close();
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('redaction removes common credentials before extraction input construction', () => {
  const text = 'api_key=sk-this-is-a-long-synthetic-secret and Authorization: Bearer abcdef123456';
  assert.doesNotMatch(redactExtractionText(text), /sk-this|abcdef123456/);
  assert.match(redactExtractionText(text), /REDACTED/);
  const input = buildExtractionInput({
    ...checkpoint('project-a', 'task-a'), id: 'checkpoint-synthetic', status: 'saved', createdAt: '2026-01-01T00:00:00.000Z', verification: 'unverified',
    sources: [
      { reference: 'src/fixture.ts', kind: 'file', verification: 'unverified' },
      { reference: '.env.production', kind: 'file', verification: 'unverified' },
    ],
  }, true, [{ reference: 'src/fixture.ts', text: 'const token = "ghp_123456789012345678901234";' }]);
  assert.doesNotMatch(input.json, /\.env\.production|ghp_1234567890/);
  assert.match(input.json, /contentIncluded/);
});

test('M1 migration upgrade preserves project, task, session association, checkpoint ID, and source attribution', () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-m1-upgrade-'));
  const migrationFolder = join(root, 'm1-migrations');
  mkdirSync(join(migrationFolder, 'meta'), { recursive: true });
  const currentMigrations = join(process.cwd(), 'drizzle');
  const journal = JSON.parse(readFileSync(join(currentMigrations, 'meta', '_journal.json'), 'utf8')) as { entries: unknown[]; [key: string]: unknown };
  journal.entries = journal.entries.slice(0, 4);
  writeFileSync(join(migrationFolder, 'meta', '_journal.json'), JSON.stringify(journal));
  for (const name of ['0000_initial.sql', '0001_checkpoint_provenance.sql', '0002_clean_thaddeus_ross.sql', '0003_third_northstar.sql']) {
    cpSync(join(currentMigrations, name), join(migrationFolder, name));
  }
  const db = new Database(join(root, 'memories.sqlite'));
  db.pragma('foreign_keys = ON');
  migrate(drizzle(db), { migrationsFolder: migrationFolder });
  db.prepare('INSERT INTO projects(id,name,git_root,created_at) VALUES(?,?,?,?)').run('legacy-project', 'Legacy project', '/synthetic/legacy', '2026-01-01T00:00:00.000Z');
  db.prepare('INSERT INTO tasks(id,project_id,objective,created_at) VALUES(?,?,?,?)').run('legacy-task', 'legacy-project', 'Legacy objective', '2026-01-01T00:00:00.000Z');
  db.prepare(`INSERT INTO checkpoints(id,project_id,task_id,dedupe_key,status,summary,details,session_agent,session_id,workspace,coverage,sources,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('legacy-checkpoint', 'legacy-project', 'legacy-task', 'legacy-key', 'saved', 'Legacy summary', 'Legacy detail', 'codex', 'legacy-session', '/synthetic/worktree', JSON.stringify({ status: 'partial', notes: 'legacy coverage' }), JSON.stringify([{ reference: 'src/legacy.ts', kind: 'file', note: 'legacy source', verification: 'unverified' }]), '2026-01-01T00:00:00.000Z');
  db.prepare(`INSERT INTO session_associations(project_id,session_id,session_agent,workspace,task_id,updated_at)
    VALUES(?,?,?,?,?,?)`).run('legacy-project', 'legacy-session', 'codex', '/synthetic/worktree', 'legacy-task', '2026-01-01T00:00:00.000Z');
  db.close();
  try {
    const upgraded = new MemoriesStore(root);
    assert.equal(upgraded.loadTask({ projectId: 'legacy-project', taskId: 'legacy-task' })?.checkpoints[0]?.id, 'legacy-checkpoint');
    assert.equal(upgraded.loadTask({ projectId: 'legacy-project', taskId: 'legacy-task' })?.task.objective, 'Legacy objective');
    assert.equal(upgraded.loadTask({ projectId: 'legacy-project', taskId: 'legacy-task' })?.checkpoints[0]?.sources[0]?.reference, 'src/legacy.ts');
    const verify = new Database(join(root, 'memories.sqlite'));
    const association = verify.prepare('SELECT project_id,task_id,session_id FROM session_associations').get() as { project_id: string; task_id: string; session_id: string };
    assert.deepEqual(association, { project_id: 'legacy-project', task_id: 'legacy-task', session_id: 'legacy-session' });
    verify.close();
    upgraded.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
