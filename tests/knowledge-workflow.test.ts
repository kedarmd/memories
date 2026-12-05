import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { MemoriesStore } from '../src/storage.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'memory-knowledge-'));
  const repo = join(root, 'repo');
  const data = join(root, 'data');
  mkdirSync(repo);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  function commit(identifier: string) {
    writeFileSync(join(repo, 'billing.ts'), `export function ${identifier}() {}\n`);
    git('add', 'billing.ts');
    git('commit', '-m', identifier);
    return git('rev-parse', 'HEAD');
  }
  return { data, repo, git, commit };
}

test('explicit MCP refresh, continuation, incremental reconciliation and durable conflict', async (t) => {
  const { data, repo, git, commit } = fixture(t);
  const first = commit('billingInvoice');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', fileURLToPath(new URL('../src/mcp.ts', import.meta.url)), '--data-dir', data],
  });
  const mcp = new Client({ name: 'knowledge-fixture', version: '1.0.0' });
  await mcp.connect(transport);
  t.after(async () => { await mcp.close(); });
  async function call(name: string, args: Record<string, unknown>) {
    const result = await mcp.callTool({ name, arguments: args });
    assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
    return (result.structuredContent as { result?: unknown } | undefined)?.result;
  }
  const scope = { projectId: 'fixture' };
  const task = { ...scope, taskId: 'handoff' };
  await call('register_project', { id: scope.projectId, name: 'Fixture', gitRoot: repo });
  await call('refresh_configure', { ...scope, branch: 'refs/heads/main' });
  async function refresh() {
    const queued = await call('refresh_enqueue', scope) as { jobId: string; status: string };
    assert.equal(queued.status, 'queued');
    for (let count = 0; count < 200; count++) {
      const result = await call('refresh_inspect', { ...scope, jobId: queued.jobId }) as {
        status: string; evidence: { mode: string }; changes: unknown[];
      };
      if (!['queued', 'running'].includes(result.status)) return { ...result, jobId: queued.jobId };
      await setTimeout(20);
    }
    throw new Error('Refresh did not reach terminal status');
  }
  assert.equal((await refresh()).evidence.mode, 'initial');
  assert.equal((await refresh()).evidence.mode, 'unchanged');
  await call('task_create', { ...scope, id: task.taskId, objective: 'Check invoice handoff' });
  const session = { ...task, sessionId: 'first-session', sessionAgent: 'codex', workspace: repo };
  await call('session_associate', session);
  const saved = await call('checkpoint_update', {
    ...session, dedupeKey: 'first', summary: 'Invoice handoff remains open', details: 'Check the committed invoice entry point.',
    coverage: { status: 'partial', notes: 'Explicit fixture checkpoint' }, sources: [],
  }) as { status: string };
  assert.equal(saved.status, 'saved');
  const second = commit('billingPayment');
  assert.equal((await call('knowledge_inspect', scope) as { freshness: string }).freshness, 'stale-or-unknown');
  const incremental = await refresh();
  assert.equal(incremental.evidence.mode, 'incremental');
  assert.equal(incremental.changes.length, 1);
  await call('task_create', { ...scope, id: 'new-task', objective: 'Work on billing payments' });
  const search = JSON.stringify(await call('knowledge_search', { ...scope, taskId: 'new-task', query: 'billing payment' }));
  assert.match(search, /billingPayment/);
  assert.match(search, new RegExp(second));
  assert.doesNotMatch(search, /handoff remains open/);
  const resume = { ...session, sessionId: 'fresh-session' };
  await call('session_associate', resume);
  assert.match(JSON.stringify(await call('task_briefing', { ...task, sessionId: resume.sessionId })), /Invoice handoff remains open/);
  git('branch', 'unrelated', first);
  git('switch', 'unrelated');
  const divergent = commit('billingRefund');
  git('switch', 'main');
  git('branch', '-f', 'unrelated', divergent);
  await call('refresh_configure', { ...scope, branch: 'unrelated' });
  const conflict = await refresh();
  assert.equal(conflict.status, 'review-required');
  const before = await call('knowledge_inspect', scope) as { verifiedCommit: string; reviews: unknown[] };
  assert.equal(before.verifiedCommit, second);
  assert.equal(before.reviews.length, 1);
  await call('knowledge_review', { ...scope, reviewId: conflict.jobId, resolution: 'accept', rationale: 'Fixture owner reviewed the changed primary branch.', reviewer: 'Fixture owner' });
  assert.equal(((await call('knowledge_inspect', scope) as { reviews: Array<{ reviewer: string | null }> }).reviews)
    .find((item) => item.reviewer === 'Fixture owner')?.reviewer, 'Fixture owner');
  assert.equal((await call('knowledge_inspect', scope) as { verifiedCommit: string }).verifiedCommit, divergent);
});

test('an interrupted local attempt needs explicit retry and cannot advance the marker', async (t) => {
  const { data, repo, commit } = fixture(t);
  const first = commit('billingInvoice');
  const scope = { projectId: 'recovery-fixture' };
  const original = new MemoriesStore(data);
  original.registerProject({ id: scope.projectId, name: 'Recovery fixture', gitRoot: repo });
  original.knowledge.configure({ ...scope, branch: 'main' });
  const request = await original.knowledge.enqueue(scope, () => false);
  assert.ok(request);
  original.close();
  const db = new Database(join(data, 'memories.sqlite'));
  db.prepare("UPDATE refresh_jobs SET status='running',attempts=1 WHERE id=?").run(request.jobId);
  db.prepare("INSERT INTO refresh_attempts(job_id,ordinal,status,started_at) VALUES(?,1,'running',?)").run(request.jobId, new Date().toISOString());
  db.close();

  const restarted = new MemoriesStore(data);
  t.after(() => restarted.close());
  restarted.knowledge.recover();
  const input = { ...scope, jobId: request.jobId };
  assert.equal(restarted.knowledge.inspectJob(input)?.status, 'failed');
  assert.equal((await restarted.knowledge.inspect(scope))?.verifiedCommit, null);
  await restarted.knowledge.retry(input, () => false);
  await restarted.knowledge.runNext();
  assert.equal(restarted.knowledge.inspectJob(input)?.attemptCount, 2);
  assert.equal((await restarted.knowledge.inspect(scope))?.verifiedCommit, first);
});

test('complete path inventory remains publishable when bounded lexical source observations are omitted', async (t) => {
  const { data, repo, git, commit } = fixture(t);
  const first = commit('billingInvoice');
  const store = new MemoriesStore(data);
  t.after(() => store.close());
  const scope = { projectId: 'coverage-fixture' };
  store.registerProject({ id: scope.projectId, name: 'Coverage fixture', gitRoot: repo });
  store.knowledge.configure({ ...scope, branch: 'main' });
  await store.knowledge.enqueue(scope, () => false);
  await store.knowledge.runNext();

  writeFileSync(join(repo, 'huge.ts'), 'x'.repeat(200_000));
  git('add', 'huge.ts');
  git('commit', '-m', 'File exceeds analysis bounds');
  const second = git('rev-parse', 'HEAD');
  const queued = await store.knowledge.enqueue(scope, () => false);
  assert.ok(queued);
  await store.knowledge.runNext();
  const secondState = store.knowledge.inspectJob({ ...scope, jobId: queued.jobId }) as unknown as { status: string; evidence: { coverage: string; notes: string[] } | null };
  assert.equal(secondState?.status, 'completed');
  assert.equal(secondState.evidence?.coverage, 'complete');
  assert.match(secondState.evidence?.notes.join(' ') ?? '', /source observations were omitted/u);
  assert.equal((await store.knowledge.inspect(scope))?.verifiedCommit, second);

  store.knowledge.configure({ ...scope, branch: 'missing' });
  const blocked = await store.knowledge.enqueue(scope, () => false);
  assert.equal(blocked?.status, 'failed');
  assert.equal(blocked?.pinnedCommit, null);
  assert.equal((await store.knowledge.inspect(scope))?.verifiedCommit, second);
  assert.equal(store.knowledge.inspectJob({ projectId: 'other', jobId: queued.jobId }), null);
});

test('additive migration indexes pre-existing saved checkpoints', async (t) => {
  const { data, repo } = fixture(t);
  mkdirSync(data, { mode: 0o700 });
  const previousMigrations = join(repo, 'previous-migrations');
  mkdirSync(join(previousMigrations, 'meta'), { recursive: true });
  const source = new URL('../drizzle/', import.meta.url);
  const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', source), 'utf8')) as {
    entries: Array<{ tag: string; idx: number }>;
  };
  journal.entries = journal.entries.filter(({ idx }) => idx < 14);
  writeFileSync(join(previousMigrations, 'meta', '_journal.json'), JSON.stringify(journal));
  for (const { tag } of journal.entries) copyFileSync(new URL(`${tag}.sql`, source), join(previousMigrations, `${tag}.sql`));

  const old = new Database(join(data, 'memories.sqlite'));
  migrate(drizzle(old), { migrationsFolder: previousMigrations });
  old.exec(`
    INSERT INTO projects(id,name,git_root,created_at) VALUES('upgrade','Upgrade',NULL,'2026-01-01');
    INSERT INTO tasks(id,project_id,objective,created_at) VALUES('old-task','upgrade','Retain checkpoint','2026-01-01');
    INSERT INTO checkpoints(id,project_id,task_id,dedupe_key,summary,details,session_agent,workspace,created_at)
      VALUES('old-checkpoint','upgrade','old-task','key','Reconciliation ledger','Old checkpoint details','codex','/fixture','2026-01-01');
    INSERT INTO knowledge_projects(project_id,branch) VALUES('upgrade','main');
    INSERT INTO refresh_provider_settings(project_id,model,categories,version)
      VALUES('upgrade','fixture-model','{"categories":["pinned-repository-source"],"identity":"fixture"}','legacy-selection-version');
  `);
  old.close();

  const upgraded = new MemoriesStore(data);
  t.after(() => upgraded.close());
  const result = await upgraded.knowledge.search({ projectId: 'upgrade', taskId: 'old-task', query: 'ledger' });
  assert.equal(result.matches[0]?.id, 'old-checkpoint');
  assert.equal(upgraded.loadTask({ projectId: 'upgrade', taskId: 'old-task' })?.checkpoints[0]?.id, 'old-checkpoint');
  const grant = new Database(join(data, 'memories.sqlite'));
  assert.deepEqual(grant.prepare('SELECT selection_version FROM refresh_provider_settings WHERE project_id=?').get('upgrade'),
    { selection_version: 'legacy-selection-version' });
  grant.close();
});

test('migration separates legacy source inventory while preserving accepted documentation', async (t) => {
  const { data, repo } = fixture(t);
  mkdirSync(data, { mode: 0o700 });
  const previousMigrations = join(repo, 'previous-migrations');
  mkdirSync(join(previousMigrations, 'meta'), { recursive: true });
  const source = new URL('../drizzle/', import.meta.url);
  const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', source), 'utf8')) as { entries: Array<{ tag: string; idx: number }> };
  journal.entries = journal.entries.filter(({ idx }) => idx < 16);
  writeFileSync(join(previousMigrations, 'meta', '_journal.json'), JSON.stringify(journal));
  for (const { tag } of journal.entries) copyFileSync(new URL(`${tag}.sql`, source), join(previousMigrations, `${tag}.sql`));

  const db = new Database(join(data, 'memories.sqlite'));
  migrate(drizzle(db), { migrationsFolder: previousMigrations });
  const path = 'src/index.ts';
  const citation = JSON.stringify({ commit: 'a'.repeat(40), path, blob: 'b'.repeat(40) });
  const legacyId = `section_${createHash('sha256').update(path).digest('hex').slice(0, 24)}`;
  const accepted = '### Application overview\n\nAccepted architectural summary.';
  db.prepare("INSERT INTO projects(id,name,git_root,created_at) VALUES('upgrade','Upgrade',NULL,'2026-01-01')").run();
  db.prepare("INSERT INTO knowledge_projects(project_id,branch) VALUES('upgrade','main')").run();
  db.prepare('INSERT INTO knowledge_sections(project_id,id,category,markdown,citation) VALUES(?,?,?,?,?)')
    .run('upgrade', legacyId, 'modules', '### src/index.ts\n\n- Main entry point.', citation);
  db.prepare('INSERT INTO knowledge_sections(project_id,id,category,markdown,citation,review_evidence) VALUES(?,?,?,?,?,?)')
    .run('upgrade', 'accepted-overview', 'architecture', accepted, citation,
      JSON.stringify({ method: 'human-review', reviewer: 'owner', rationale: 'Accepted before upgrade.', jobId: 'legacy-review', citations: [] }));
  db.close();

  const upgraded = new MemoriesStore(data);
  t.after(() => upgraded.close());
  const inspect = new Database(join(data, 'memories.sqlite'));
  assert.deepEqual(inspect.prepare('SELECT path,markdown FROM knowledge_inventory WHERE project_id=?').all('upgrade'), [
    { path, markdown: '### src/index.ts\n\n- Main entry point.' },
  ]);
  assert.deepEqual(inspect.prepare('SELECT id,markdown,document_key,title,source_paths FROM knowledge_sections WHERE project_id=?').all('upgrade'), [
    { id: 'accepted-overview', markdown: accepted, document_key: 'accepted-overview', title: 'Application overview', source_paths: JSON.stringify([path]) },
  ]);
  assert.equal((inspect.prepare('SELECT count(*) AS count FROM knowledge_fts WHERE section_id=?').get(legacyId) as { count: number }).count, 0);
  assert.equal((inspect.prepare('SELECT count(*) AS count FROM knowledge_inventory_fts WHERE path=?').get(path) as { count: number }).count, 1);
  inspect.close();
});

test('changed source cited by a historical decision proposal requires review', async (t) => {
  const { data, repo, commit } = fixture(t);
  const first = commit('billingInvoice');
  const store = new MemoriesStore(data);
  t.after(() => store.close());
  const scope = { projectId: 'decision-fixture' };
  const task = { ...scope, taskId: 'decision-task' };
  store.registerProject({ id: scope.projectId, name: 'Decision fixture', gitRoot: repo });
  store.createTask({ ...scope, id: task.taskId, objective: 'Record a billing decision' });
  const checkpoint = store.saveCheckpoint({
    ...task, dedupeKey: 'historical', summary: 'Billing decision', details: 'Billing decision recorded for later review.',
    sessionAgent: 'codex', workspace: repo, coverage: { status: 'partial', notes: '' }, sources: [{ kind: 'file', reference: 'billing.ts' }],
  });
  store.knowledge.configure({ ...scope, branch: 'main' });
  await store.knowledge.enqueue(scope, () => false);
  await store.knowledge.runNext();

  // Persist a synthetic Batch A proposal to exercise reconciliation without provider consent or invocation.
  const db = new Database(join(data, 'memories.sqlite'));
  db.pragma('foreign_keys = ON');
  db.prepare(`INSERT INTO extraction_jobs(id,project_id,task_id,checkpoint_id,idempotency_key,request_hash,status,created_at,updated_at)
    VALUES('decision-extraction',?,?,?,'fixture','fixture','completed','2026-01-01','2026-01-01')`)
    .run(scope.projectId, task.taskId, checkpoint.id);
  db.prepare(`INSERT INTO extraction_proposals(id,project_id,task_id,job_id,checkpoint_id,payload,created_at)
    VALUES('decision-proposal',?,?,'decision-extraction',?,?,'2026-01-01')`)
    .run(scope.projectId, task.taskId, checkpoint.id, JSON.stringify({
      checkpointId: checkpoint.id, status: 'proposed-unverified', uncertainties: [],
      claims: [{ kind: 'decision', text: 'Support invoice billing', epistemicStatus: 'reported', sourceReferences: ['billing.ts'], uncertainty: 'Fixture' }],
    }));
  db.close();

  commit('billingPayment');
  const queued = await store.knowledge.enqueue(scope, () => false);
  assert.ok(queued);
  await store.knowledge.runNext();
  const review = store.knowledge.inspectJob({ ...scope, jobId: queued.jobId });
  assert.equal(review?.status, 'review-required');
  assert.match(review?.error ?? '', /decision-proposal/);
  assert.equal((await store.knowledge.inspect(scope))?.verifiedCommit, first);
  assert.equal(store.loadTask(task)?.checkpoints[0]?.id, checkpoint.id);
});

test('branch reconfiguration during analysis prevents publication by a stale attempt', async (t) => {
  const { data, repo, git, commit } = fixture(t);
  const first = commit('billingInvoice');
  git('branch', 'other');
  const store = new MemoriesStore(data);
  t.after(() => store.close());
  const scope = { projectId: 'reconfigured' };
  store.registerProject({ id: scope.projectId, name: 'Reconfigured fixture', gitRoot: repo });
  store.knowledge.configure({ ...scope, branch: 'main' });
  await store.knowledge.enqueue(scope, () => false);
  await store.knowledge.runNext();

  commit('billingPayment');
  const next = await store.knowledge.enqueue(scope, () => false);
  assert.ok(next);
  const processing = store.knowledge.runNext();
  store.knowledge.configure({ ...scope, branch: 'other' });
  await processing;
  const outcome = store.knowledge.inspectJob({ ...scope, jobId: next.jobId });
  assert.equal(outcome?.status, 'failed');
  assert.equal(outcome?.attemptCount, 1);
  assert.equal((await store.knowledge.inspect(scope))?.verifiedCommit, first);
});

test('stored browser freshness surfaces a configured branch change without checking Git', async (t) => {
  const { data, repo, commit } = fixture(t);
  commit('billingInvoice');
  const store = new MemoriesStore(data);
  t.after(() => store.close());
  const scope = { projectId: 'stored-freshness' };
  store.registerProject({ id: scope.projectId, name: 'Stored freshness fixture', gitRoot: repo });
  store.knowledge.configure({ ...scope, branch: 'main' });
  await store.knowledge.enqueue(scope, () => false);
  await store.knowledge.runNext();
  const current = store.knowledge.inspectStored(scope);
  assert.equal(current.freshness, 'primary-ref-unchecked');
  assert.equal(current.sections.length, 0, 'raw source observations are not published project documents');
  assert.ok(current.inventory.observations > 0);
  store.knowledge.configure({ ...scope, branch: 'other' });
  const changed = store.knowledge.inspectStored(scope);
  assert.equal(changed.freshness, 'primary-branch-changed');
  assert.equal(changed.coverage.inventory.status, 'partial');
  assert.ok(changed.coverage.inventory.omissions.some((note) => /last verified branch/u.test(note)));
  assert.ok(changed.sections.every((section) => section.freshness === 'primary-branch-changed'));
});

test('explicit pinned path scope stays separate from complete local inventory coverage', async (t) => {
  const { data, repo, git, commit } = fixture(t);
  for (let index = 0; index < 245; index += 1) {
    writeFileSync(join(repo, `module-${String(index).padStart(3, '0')}.ts`), `export const module${index} = ${index};\n`);
  }
  writeFileSync(join(repo, 'oversized.ts'), `export const oversized = '${'x'.repeat(100_000)}';\n`);
  git('add', '.');
  git('commit', '-m', 'Large bounded inventory');
  const pinned = git('rev-parse', 'HEAD');
  const store = new MemoriesStore(data);
  t.after(() => store.close());
  const scope = { projectId: 'large-repository' };
  store.registerProject({ id: scope.projectId, name: 'Large repository', gitRoot: repo });
  store.knowledge.configure({ ...scope, branch: 'main' });
  store.configureExecutor({ provider: 'codex-cli', model: 'fixture-model', consentCategories: [], enabled: true });
  store.knowledge.configureProvider({ ...scope, provider: 'codex-cli', consentCategories: ['pinned-repository-source'] }, store.executorSelection());

  const full = await store.knowledge.enqueue(scope, () => false);
  assert.ok(full);
  await store.knowledge.runNext();
  const fullState = store.knowledge.inspectJob({ ...scope, jobId: full.jobId });
  assert.ok(fullState);
  assert.equal(fullState.status, 'completed');
  assert.equal((await store.knowledge.inspect(scope))?.verifiedCommit, pinned);

  const selected = 'module-244.ts';
  const bounded = await store.knowledge.enqueue({ ...scope, mode: 'provider', paths: [selected] }, () => false);
  assert.ok(bounded);
  const runner = await store.knowledge.runNext();
  assert.equal(typeof runner, 'object');
  const boundedState = store.knowledge.inspectJob({ ...scope, jobId: bounded.jobId }) as unknown as { sourceScope: string[]; evidence: { coverage: string; notes: string[] }; pinnedCommit: string };
  assert.ok(boundedState);
  assert.deepEqual(boundedState.sourceScope, [selected]);
  assert.equal(boundedState.evidence.coverage, 'partial');
  assert.match(boundedState.evidence.notes.join(' '), /explicitly selected source paths/);
  assert.equal((await store.knowledge.inspect(scope))?.verifiedCommit, pinned);
  assert.equal(boundedState.pinnedCommit, pinned);
});
