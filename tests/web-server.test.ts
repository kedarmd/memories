import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { MemoriesStore } from '../src/storage.ts';
import { createBrowserServer, listenBrowser, type BrowserCore } from '../src/web-server.ts';

test('browser API requires its local session token and rejects cross-origin or mutating requests', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-web-'));
  const webRoot = join(root, 'web');
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, 'index.html'), '<main>Memories</main>');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls: Array<{ op: string; input: unknown }> = [];
  const core: BrowserCore = { call: async (op, input) => { calls.push({ op, input }); return { items: [{ id: 'proj', name: 'Fixture' }], offset: 0, limit: 50, total: 1, hasMore: false }; } };
  const browser = createBrowserServer(core, { webRoot });
  const link = await listenBrowser(browser);
  t.after(async () => { await browser.close(); });
  const url = new URL(link);
  const address = browser.server.address();
  assert.equal(address && typeof address !== 'string' ? address.address : null, '127.0.0.1');
  const endpoint = `${url.origin}/api/projects`;
  const token = url.hash.slice(1);

  const denied = await fetch(endpoint);
  assert.equal(denied.status, 401);
  assert.equal(calls.length, 0);

  const crossOrigin = await fetch(endpoint, { headers: { authorization: `Bearer ${token}`, origin: 'https://attacker.example' } });
  assert.equal(crossOrigin.status, 403);
  const mutation = await fetch(endpoint, { method: 'POST', headers: { authorization: `Bearer ${token}`, origin: url.origin, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(mutation.status, 405);
  const spoofedHost = await new Promise<number>((resolveStatus, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port: Number(url.port), path: '/api/projects', method: 'GET',
      headers: { authorization: `Bearer ${token}`, origin: url.origin, host: 'attacker.example' } }, (response) => {
      response.resume();
      response.once('end', () => resolveStatus(response.statusCode ?? 0));
    });
    request.once('error', reject);
    request.end();
  });
  assert.equal(spoofedHost, 421);
  assert.equal(calls.length, 0);

  const allowed = await fetch(endpoint, { headers: { authorization: `Bearer ${token}`, origin: url.origin } });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), { result: { items: [{ id: 'proj', name: 'Fixture' }], offset: 0, limit: 50, total: 1, hasMore: false } });
  assert.deepEqual(calls, [{ op: 'browser-projects', input: { offset: 0, limit: 50 } }]);
});

test('browser API only routes explicitly scoped read operations and static assets have a restrictive policy', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-web-'));
  const webRoot = join(root, 'web');
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, 'index.html'), '<main>Memories</main>');
  writeFileSync(join(root, 'private.txt'), 'not for the browser');
  symlinkSync(join(root, 'private.txt'), join(webRoot, 'leak.txt'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls: Array<{ op: string; input: unknown }> = [];
  const core: BrowserCore = { call: async (op, input) => { calls.push({ op, input }); return { projectId: 'proj', matches: [] }; } };
  const browser = createBrowserServer(core, { webRoot });
  const link = await listenBrowser(browser);
  t.after(async () => { await browser.close(); });
  const url = new URL(link);
  const headers = { authorization: `Bearer ${url.hash.slice(1)}`, origin: url.origin };

  const scoped = await fetch(`${url.origin}/api/projects/proj/search?q=architecture`, { headers });
  assert.equal(scoped.status, 200);
  assert.deepEqual(calls[0], { op: 'browser-search', input: { projectId: 'proj', query: 'architecture' } });

  const readRoutes = [
    ['/api/projects/proj', 'browser-project', { projectId: 'proj' }],
    ['/api/projects/proj/tasks', 'browser-tasks', { projectId: 'proj', offset: 0, limit: 50 }],
    ['/api/projects/proj/tasks/task-a', 'browser-task', { projectId: 'proj', taskId: 'task-a' }],
    ['/api/projects/proj/knowledge', 'browser-knowledge', { projectId: 'proj' }],
    ['/api/projects/proj/knowledge/sections?id=section-a', 'browser-knowledge', { projectId: 'proj', sectionId: 'section-a' }],
  ] as const;
  for (const [path, op, input] of readRoutes) {
    const response = await fetch(`${url.origin}${path}`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.at(-1), { op, input });
  }

  const projectPage = await fetch(`${url.origin}/api/projects?offset=50&limit=10`, { headers });
  assert.equal(projectPage.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'browser-projects', input: { offset: 50, limit: 10 } });
  const taskPage = await fetch(`${url.origin}/api/projects/proj/tasks?offset=50&limit=10`, { headers });
  assert.equal(taskPage.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'browser-tasks', input: { projectId: 'proj', offset: 50, limit: 10 } });

  const malformed = await fetch(`${url.origin}/api/projects/%2F/search?q=architecture`, { headers });
  assert.equal(malformed.status, 400);
  const hiddenWrite = await fetch(`${url.origin}/api/projects/proj/refresh`, { headers });
  assert.equal(hiddenWrite.status, 404);
  assert.equal(calls.length, 8);

  const page = await fetch(url.origin, { redirect: 'manual' });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.match(await page.text(), /Memories/);
  const symlink = await fetch(`${url.origin}/leak.txt`);
  assert.equal(symlink.status, 404);
});

test('browser API accepts only scoped review resolution and one-shot memory chat POSTs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-web-post-'));
  const webRoot = join(root, 'web');
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, 'index.html'), '<main>Memories</main>');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls: Array<{ op: string; input: unknown }> = [];
  const core: BrowserCore = { call: async (op, input) => { calls.push({ op, input }); return { projectId: 'proj', reviews: [] }; } };
  const browser = createBrowserServer(core, { webRoot });
  const link = await listenBrowser(browser);
  t.after(async () => { await browser.close(); });
  const url = new URL(link);
  const headers = { authorization: `Bearer ${url.hash.slice(1)}`, 'content-type': 'application/json' };
  const deniedOrigin = await fetch(`${url.origin}/api/projects/proj/reviews`, { method: 'POST', headers: { ...headers, origin: 'https://attacker.example' }, body: JSON.stringify({}) });
  assert.equal(deniedOrigin.status, 403);
  const mismatch = await fetch(`${url.origin}/api/projects/proj/reviews`, { method: 'POST', headers, body: JSON.stringify({ projectId: 'other', reviewId: 'review-1', resolution: 'dismiss', rationale: 'Reviewed', reviewer: 'Owner' }) });
  assert.equal(mismatch.status, 400);
  const review = await fetch(`${url.origin}/api/projects/proj/reviews`, { method: 'POST', headers, body: JSON.stringify({ projectId: 'proj', reviewId: 'review-1', resolution: 'dismiss', rationale: 'Reviewed', reviewer: 'Owner' }) });
  assert.equal(review.status, 200);
  const chat = await fetch(`${url.origin}/api/projects/proj/chat`, { method: 'POST', headers, body: JSON.stringify({ projectId: 'proj', query: 'What changed?', allowInference: false }) });
  assert.equal(chat.status, 200);
  assert.deepEqual(calls, [
    { op: 'browser-review-resolve', input: { projectId: 'proj', reviewId: 'review-1', resolution: 'dismiss', rationale: 'Reviewed', reviewer: 'Owner' } },
    { op: 'browser-chat', input: { projectId: 'proj', query: 'What changed?', allowInference: false } },
  ]);
  const tooLarge = await fetch(`${url.origin}/api/projects/proj/chat`, { method: 'POST', headers, body: JSON.stringify({ projectId: 'proj', query: 'x'.repeat(17_000), allowInference: false }) });
  assert.equal(tooLarge.status, 413);
});

test('browser project onboarding and archive routes are narrow, authenticated core operations', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-web-projects-'));
  const webRoot = join(root, 'web');
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, 'index.html'), '<main>Memories</main>');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls: Array<{ op: string; input: unknown }> = [];
  const core: BrowserCore = { call: async (op, input) => { calls.push({ op, input }); return { ok: true }; } };
  const browser = createBrowserServer(core, { webRoot });
  const link = await listenBrowser(browser);
  t.after(async () => { await browser.close(); });
  const url = new URL(link);
  const headers = { authorization: `Bearer ${url.hash.slice(1)}`, 'content-type': 'application/json', origin: url.origin };
  const preview = await fetch(`${url.origin}/api/projects/preview`, { method: 'POST', headers, body: JSON.stringify({ path: '/tmp/example' }) });
  assert.equal(preview.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'project-preview', input: { path: '/tmp/example' } });
  const identity = 'a'.repeat(64);
  const registration = await fetch(`${url.origin}/api/projects/register`, { method: 'POST', headers, body: JSON.stringify({ path: '/tmp/example', id: 'example', name: 'Example', branch: null, initialRefresh: false, expectedGitRoot: '/tmp/example', expectedIdentity: identity }) });
  assert.equal(registration.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'project-register', input: { path: '/tmp/example', id: 'example', name: 'Example', branch: null, initialRefresh: false, expectedGitRoot: '/tmp/example', expectedIdentity: identity } });
  const archive = await fetch(`${url.origin}/api/projects/example/archive`, { method: 'POST', headers, body: '{}' });
  assert.equal(archive.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'project-archive', input: { projectId: 'example' } });
  const restorePreview = await fetch(`${url.origin}/api/projects/example/restore-preview`, { method: 'POST', headers, body: '{}' });
  assert.equal(restorePreview.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'project-restore-preview', input: { projectId: 'example' } });
  const restore = await fetch(`${url.origin}/api/projects/example/restore`, { method: 'POST', headers, body: JSON.stringify({ expectedIdentity: identity }) });
  assert.equal(restore.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'project-restore', input: { projectId: 'example', expectedIdentity: identity } });
  const settingsPreview = await fetch(`${url.origin}/api/projects/example/settings-preview`, { method: 'POST', headers, body: JSON.stringify({ projectId: 'example', path: '/tmp/worktree' }) });
  assert.equal(settingsPreview.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'project-update-preview', input: { projectId: 'example', path: '/tmp/worktree' } });
  const settings = await fetch(`${url.origin}/api/projects/example/settings`, { method: 'POST', headers, body: JSON.stringify({ projectId: 'example', name: 'Renamed', expectedRevision: identity, expectedIdentity: identity }) });
  assert.equal(settings.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'project-update', input: { projectId: 'example', name: 'Renamed', expectedRevision: identity, expectedIdentity: identity } });
  const list = await fetch(`${url.origin}/api/projects?archived=true`, { headers });
  assert.equal(list.status, 200);
  assert.deepEqual(calls.at(-1), { op: 'project-list', input: { offset: 0, limit: 50, archived: true } });
  const arbitraryPath = await fetch(`${url.origin}/api/files?path=/etc/passwd`, { headers });
  assert.equal(arbitraryPath.status, 404);
});

test('browser disconnect cancels the scoped core chat request', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-web-cancel-'));
  const webRoot = join(root, 'web');
  mkdirSync(webRoot);
  writeFileSync(join(webRoot, 'index.html'), '<main>Memories</main>');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let coreSignal: AbortSignal | undefined;
  const core: BrowserCore = { call: async (_op, _input, signal) => {
    coreSignal = signal;
    return await new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  } };
  const browser = createBrowserServer(core, { webRoot });
  const link = await listenBrowser(browser);
  t.after(async () => { await browser.close(); });
  const url = new URL(link);
  const controller = new AbortController();
  const pending = fetch(`${url.origin}/api/projects/proj/chat`, {
    method: 'POST', signal: controller.signal,
    headers: { authorization: `Bearer ${url.hash.slice(1)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'proj', query: 'Question', allowInference: true }),
  });
  for (let count = 0; count < 50 && !coreSignal; count++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(coreSignal, 'the scoped browser request reached the shared core');
  controller.abort();
  await assert.rejects(pending);
  for (let count = 0; count < 50 && !coreSignal?.aborted; count++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(coreSignal?.aborted, true);
});

test('browser read models retain project/task scope and persisted checkpoint status', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-browser-records-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new MemoriesStore(join(root, 'data'));
  t.after(() => store.close());
  store.registerProject({ id: 'one', name: 'Project One' });
  store.registerProject({ id: 'two', name: 'Project Two' });
  store.createTask({ projectId: 'one', id: 'task-a', objective: 'Review the store' });
  store.createTask({ projectId: 'two', id: 'task-b', objective: 'Inspect a separate project' });
  store.saveCheckpoint({
    projectId: 'one', taskId: 'task-a', dedupeKey: 'saved-once', summary: 'Saved handoff', details: 'Continue at the store boundary.',
    sessionAgent: 'fixture-agent', sessionId: 'fixture-session', workspace: '/tmp/project-one',
    coverage: { status: 'partial', notes: 'One focused area remains.' }, sources: [{ reference: 'src/store.ts', kind: 'file' }],
  });

  const projects = (store.listProjects({ offset: 0, limit: 50 }) as { items: Array<{ id: string; knowledge: { freshness: string } }> }).items;
  assert.deepEqual(projects.map(({ id }) => id), ['one', 'two']);
  assert.equal(projects[0]?.knowledge.freshness, 'no-verified-refresh');
  const tasks = (store.listTasks({ projectId: 'one' }) as { items: Array<{ id: string; checkpointCount: number }> }).items;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.id, 'task-a');
  assert.equal(tasks[0]?.checkpointCount, 1);
  assert.equal((store.listTasks({ projectId: 'two' }) as { items: unknown[] }).items.length, 1);
  assert.equal(store.loadTask({ projectId: 'one', taskId: 'task-b' }), null);
  const record = store.loadTask({ projectId: 'one', taskId: 'task-a' });
  assert.equal(record?.checkpoints.length, 1);
  assert.equal(record?.checkpoints[0]?.status, 'saved');
  assert.equal(record?.checkpoints[0]?.verification, 'unverified');
  assert.equal(record?.checkpoints[0]?.sources[0]?.verification, 'unverified');
  assert.equal(record?.omittedCheckpointCount, 0);
  for (let index = 0; index < 21; index += 1) {
    store.saveCheckpoint({
      projectId: 'one', taskId: 'task-a', dedupeKey: `saved-${index}`, summary: `Saved checkpoint ${index}`, details: 'Saved history record.',
      sessionAgent: 'fixture-agent', workspace: '/tmp/project-one', coverage: { status: 'partial', notes: '' }, sources: [],
    });
  }
  const boundedRecord = store.loadTask({ projectId: 'one', taskId: 'task-a' });
  assert.equal(boundedRecord?.checkpoints.length, 20);
  assert.equal(boundedRecord?.omittedCheckpointCount, 2);
  assert.equal(boundedRecord?.truncated, true);
});

test('browser project and task listings are paged with explicit totals', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-browser-pages-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new MemoriesStore(join(root, 'data'));
  t.after(() => store.close());
  store.registerProject({ id: 'paged', name: 'Paged fixture' });
  for (let index = 0; index < 105; index += 1) {
    const id = `task-${String(index).padStart(3, '0')}`;
    store.createTask({ projectId: 'paged', id, objective: `Task ${index}` });
    store.registerProject({ id: `project-${String(index).padStart(3, '0')}`, name: `Project ${index}` });
  }
  const projects = store.listProjects({ offset: 0, limit: 50 });
  assert.equal(projects.items.length, 50);
  assert.equal(projects.total, 106);
  assert.equal(projects.hasMore, true);
  const nextProjects = store.listProjects({ offset: 50, limit: 50 });
  assert.equal(nextProjects.items.length, 50);
  assert.notEqual(nextProjects.items[0]?.id, projects.items[0]?.id);
  const tasks = store.listTasks({ projectId: 'paged', offset: 0, limit: 50 });
  assert.equal(tasks.items.length, 50);
  assert.equal(tasks.total, 105);
  assert.equal(tasks.hasMore, true);
  assert.equal(store.listTasks({ projectId: 'paged', offset: 100, limit: 50 }).items.length, 5);
  assert.throws(() => store.listTasks({ projectId: 'paged', offset: 0, limit: 101 }));
});

test('stored browser projections preserve refresh attempts, scoped coverage, review citations, and task status', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-browser-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new MemoriesStore(join(root, 'data'));
  t.after(() => store.close());
  store.registerProject({ id: 'evidence', name: 'Evidence fixture', gitRoot: root });
  store.knowledge.configure({ projectId: 'evidence', branch: 'main' });
  store.createTask({ projectId: 'evidence', id: 'task-evidence', objective: 'Trace invoice handling' });
  store.saveCheckpoint({ projectId: 'evidence', taskId: 'task-evidence', dedupeKey: 'evidence-cp',
    summary: 'Invoice handling decision', details: 'Invoice processing uses the ledger reconciliation path.',
    sessionAgent: 'fixture-agent', workspace: root, coverage: { status: 'partial', notes: 'One flow only.' },
    sources: [{ reference: 'src/ledger.ts', kind: 'file', note: 'Caller-reported source.' }] });
  const db = new Database(store.databasePath);
  try {
    db.prepare("UPDATE knowledge_projects SET verified_branch='main',verified_commit='commit-main'").run();
    const citations = [
      { path: 'src/billing.ts', blob: 'a'.repeat(40), commit: 'commit-old', startLine: 3, endLine: 8 },
      { path: 'src/invoice.ts', blob: 'b'.repeat(40), commit: 'commit-old', startLine: 12, endLine: 15 },
    ];
    db.prepare(`INSERT INTO knowledge_sections(project_id,id,category,markdown,citation,review_evidence) VALUES(?,?,?,?,?,?)`).run(
      'evidence', 'reviewed-billing', 'business', '### Billing\n\nReviewed billing behavior.', JSON.stringify(citations[0]),
      JSON.stringify({ method: 'human-review', reviewer: 'Fixture reviewer', rationale: 'Compared both source ranges.', jobId: 'review-job', citations }),
    );
    db.prepare(`INSERT INTO knowledge_sections(project_id,id,category,markdown,citation) VALUES(?,?,?,?,?)`).run(
      'evidence', 'current-billing', 'modules', '### Current billing\n\nStored current section.',
      JSON.stringify({ path: 'src/current.ts', blob: 'c'.repeat(40), commit: 'commit-main' }),
    );
    const addRefresh = (id: string, status: string, snapshot: unknown, attemptStatus: string, sourceScope: string | null, error: string | null) => {
      db.prepare(`INSERT INTO refresh_jobs(id,project_id,branch,revision,commit_id,status,attempts,snapshot,error,created_at,provider_consent,source_scope)
        VALUES(?, 'evidence','main',1,'commit-main',?,1,?,?,?, ?,?)`).run(id, status, JSON.stringify(snapshot), error, `2026-12-05T00:00:0${id.endsWith('1') ? '1' : id.endsWith('2') ? '2' : '3'}.000Z`, id === 'job-1' ? 'consent-v1' : null, sourceScope);
      db.prepare('INSERT INTO refresh_attempts(job_id,ordinal,status,started_at,finished_at,error) VALUES(?,1,?,?,?,?)')
        .run(id, attemptStatus, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:01.000Z', error);
    };
    addRefresh('job-1', 'completed', { mode: 'incremental', coverage: 'partial', notes: ['Only the selected path was analyzed.'] }, 'completed', JSON.stringify(['src/billing.ts']), null);
    addRefresh('job-2', 'failed', null, 'failed', null, 'Fixture attempt failed.');
    addRefresh('job-3', 'review-required', { mode: 'initial', coverage: 'partial', notes: ['A primary-ref conflict requires owner review.'] }, 'review-required', null, 'Primary ref moved.');
    db.prepare("UPDATE knowledge_projects SET branch='trunk'").run();
  } finally { db.close(); }

  const knowledge = store.knowledge.inspectStored({ projectId: 'evidence', sectionId: 'reviewed-billing' }) as {
    branch: string; verifiedBranch: string; section: { freshness: string; citations: Array<{ path: string; startLine: number; endLine: number }>; reviewEvidence: { reviewer: string; rationale: string } };
    sections: Array<{ freshness: string }>;
    jobs: Array<{ id: string; status: string; sourceScope: string[] | null; evidence: { coverage: string } | null; attempts: Array<{ status: string; error: string | null }> }>;
  };
  assert.equal(knowledge.branch, 'trunk');
  assert.equal(knowledge.verifiedBranch, 'main');
  assert.equal(knowledge.section.freshness, 'primary-branch-changed');
  assert.equal(knowledge.sections.find(({ freshness }) => freshness)?.freshness, 'primary-branch-changed');
  const currentSection = store.knowledge.inspectStored({ projectId: 'evidence', sectionId: 'current-billing' }) as { section: { freshness: string } };
  assert.equal(currentSection.section.freshness, 'primary-branch-changed');
  assert.equal(knowledge.section.citations.length, 2);
  assert.deepEqual(knowledge.section.citations.map(({ path, startLine, endLine }) => [path, startLine, endLine]), [
    ['src/billing.ts', 3, 8], ['src/invoice.ts', 12, 15],
  ]);
  assert.equal(knowledge.section.reviewEvidence.reviewer, 'Fixture reviewer');
  assert.equal(knowledge.section.reviewEvidence.rationale, 'Compared both source ranges.');
  assert.deepEqual(knowledge.jobs.map(({ status }) => status), ['review-required', 'failed', 'completed']);
  const completed = knowledge.jobs.find(({ id }) => id === 'job-1');
  assert.equal(completed?.evidence?.coverage, 'partial');
  assert.deepEqual(completed?.sourceScope, ['src/billing.ts']);
  assert.equal(knowledge.jobs.find(({ id }) => id === 'job-2')?.attempts[0]?.error, 'Fixture attempt failed.');
  assert.equal(knowledge.jobs.find(({ id }) => id === 'job-3')?.attempts[0]?.status, 'review-required');
  const search = store.knowledge.searchStored({ projectId: 'evidence', taskId: 'task-evidence', query: 'invoice processing ledger' }) as {
    matches: Array<{ kind: string; status?: string; citations?: Array<{ reference: string; verification: string }> }>;
  };
  const taskHit = search.matches.find(({ kind }) => kind === 'task-checkpoint');
  assert.equal(taskHit?.status, 'saved');
  assert.deepEqual(taskHit?.citations?.map(({ reference, verification }) => [reference, verification]), [['src/ledger.ts', 'unverified']]);
});
