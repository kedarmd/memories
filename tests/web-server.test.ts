import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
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
  const mutation = await fetch(endpoint, { method: 'POST', headers: { authorization: `Bearer ${token}`, origin: url.origin } });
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
