import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { runCapture } from '../src/capture.ts';
import { SharedCoreClient } from '../src/shared-core.ts';

test('lifecycle delivery only saves an explicitly staged matching checkpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-capture-test-'));
  const client = new SharedCoreClient(root);
  const scope = { projectId: 'p', taskId: 't', sessionId: 'native-codex' };
  const association = { ...scope, sessionAgent: 'codex', workspace: '/workspace' };
  const draft = {
    ...association,
    approved: true,
    summary: 'Implemented the scoped change',
    details: 'Run the focused tests next.',
    coverage: { status: 'complete', notes: 'Only one working tree checked.' },
    sources: [{ kind: 'file', reference: 'src/index.ts' }],
  };
  const event = { hook_event_name: 'Stop', stop_hook_active: false, session_id: scope.sessionId, cwd: association.workspace,
    transcript_path: '/path/that/must/not/be/read' };
  try {
    await client.connect();
    await client.call('register-project', { id: 'p', name: 'Project' });
    for (const id of ['t', 'other']) await client.call('task-create', { projectId: 'p', id, objective: 'Test capture ' + id });

    assert.deepEqual(await runCapture('codex-stop', root, event), { status: 'skipped', reason: 'no-approved-draft' });
    await assert.rejects(runCapture('stage', root, draft));
    await client.call('session-associate', association);
    await assert.rejects(runCapture('stage', root, { ...draft, approved: false }));
    await assert.rejects(runCapture('stage', root, { ...draft, details: 'a'.repeat(20_001) }));
    await assert.rejects(runCapture('stage', root, { ...draft, workspace: '/other' }));
    assert.deepEqual(await runCapture('stage', root, draft), { status: 'staged' });
    const dir = join(root, 'capture-drafts');
    const [entry] = readdirSync(dir);
    assert.ok(entry);
    const file = join(dir, entry);
    assert.equal(statSync(file).mode & 0o777, 0o600);

    assert.equal((await runCapture('codex-stop', root, { ...event, session_id: 'different-session' })).status, 'skipped');
    assert.equal((await runCapture('codex-stop', root, { ...event, cwd: '/other' })).status, 'skipped');
    assert.equal((await runCapture('codex-stop', root, { ...event, hook_event_name: 'PreCompact' })).status, 'skipped');
    assert.equal((await runCapture('codex-stop', root, { ...event, stop_hook_active: true })).status, 'skipped');
    assert.equal((await runCapture('opencode-success', root, {
      type: 'session.execution.succeeded', sessionId: scope.sessionId, workspace: association.workspace,
    })).status, 'skipped');
    const originalSource = process.env.CODEX_THREAD_SOURCE;
    try {
      process.env.CODEX_THREAD_SOURCE = 'memories-extraction';
      assert.deepEqual(await runCapture('codex-stop', root, event), { status: 'skipped', reason: 'extraction-session' });
    } finally {
      if (originalSource === undefined) delete process.env.CODEX_THREAD_SOURCE;
      else process.env.CODEX_THREAD_SOURCE = originalSource;
    }

    await client.call('session-associate', { ...association, taskId: 'other' });
    await assert.rejects(runCapture('codex-stop', root, event));
    await client.call('session-associate', association);
    const receipts = await Promise.all([runCapture('codex-stop', root, event), runCapture('codex-stop', root, event)]);
    assert.equal(receipts[0]?.status, 'saved');
    assert.deepEqual(receipts[0], receipts[1]);
    const briefing = await client.call('task-briefing', scope) as { checkpoints: Array<{
      coverage: { status: string }; sources: Array<{ verification: string }>;
    }> };
    assert.equal(briefing.checkpoints.length, 1);
    assert.equal(briefing.checkpoints[0]?.coverage.status, 'partial');
    assert.equal(briefing.checkpoints[0]?.sources[0]?.verification, 'unverified');

    chmodSync(file, 0o644);
    await assert.rejects(runCapture('codex-stop', root, event));
    rmSync(file);
    symlinkSync('/etc/passwd', file);
    await assert.rejects(runCapture('codex-stop', root, event));
    await runCapture('discard', root, { sessionId: scope.sessionId, sessionAgent: association.sessionAgent });
    assert.equal((await runCapture('codex-stop', root, event)).status, 'skipped');

    const oc = { ...association, sessionId: 'ses_native_opencode', sessionAgent: 'opencode' };
    await client.call('session-associate', oc);
    await runCapture('stage', root, { ...draft, ...oc });
    assert.equal((await runCapture('opencode-success', root, {
      type: 'session.execution.succeeded', sessionId: oc.sessionId, workspace: oc.workspace,
    })).status, 'saved');
  } finally {
    client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('capture drafts from before archive or root lifecycle changes stay stale after restore and reassociation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-capture-generation-'));
  const client = new SharedCoreClient(root);
  const association = { projectId: 'generation-project', taskId: 'generation-task', sessionId: 'generation-session', sessionAgent: 'codex', workspace: '/workspace' };
  const draft = { ...association, approved: true, summary: 'Before archive', details: 'Must not deliver after restore.', coverage: { status: 'complete', notes: '' }, sources: [] };
  const event = { hook_event_name: 'Stop', stop_hook_active: false, session_id: association.sessionId, cwd: association.workspace };
  try {
    await client.connect();
    await client.call('register-project', { id: association.projectId, name: 'Generation project' });
    await client.call('task-create', { projectId: association.projectId, id: association.taskId, objective: 'Lifecycle generation' });
    await client.call('session-associate', association);
    await runCapture('stage', root, draft);
    await client.call('project-archive', { projectId: association.projectId });
    await client.call('project-restore', { projectId: association.projectId });
    await client.call('session-associate', association);
    await assert.rejects(runCapture('codex-stop', root, event), /staged before a project lifecycle change/u);
    const legacySave = { ...association, dedupeKey: 'late-legacy-save', summary: 'Late legacy save', details: 'Should be rejected without generation.', coverage: { status: 'complete', notes: '' }, sources: [] };
    await assert.rejects(client.call('checkpoint-save', legacySave), /fresh task briefing/u);
    const currentBriefing = await client.call('task-briefing', { projectId: association.projectId, taskId: association.taskId, sessionId: association.sessionId }) as { lifecycleVersion: number };
    assert.equal((await client.call('checkpoint-save', { ...legacySave, lifecycleVersion: currentBriefing.lifecycleVersion }) as { summary: string }).summary, 'Late legacy save');
    const packet = await client.call('task-load', { projectId: association.projectId, taskId: association.taskId }) as { checkpoints: unknown[] };
    assert.equal(packet.checkpoints.length, 1);
  } finally { client.close(); rmSync(root, { recursive: true, force: true }); }
});

test('capture staging rolls back if archive commits after briefing and before draft write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-capture-stage-race-'));
  const marker = join(root, 'stage-ready');
  const release = join(root, 'stage-release');
  const previous = {
    marker: process.env.MEMORIES_TEST_CAPTURE_STAGE_MARKER,
    release: process.env.MEMORIES_TEST_CAPTURE_STAGE_RELEASE,
  };
  process.env.MEMORIES_TEST_CAPTURE_STAGE_MARKER = marker;
  process.env.MEMORIES_TEST_CAPTURE_STAGE_RELEASE = release;
  const client = new SharedCoreClient(root);
  const association = { projectId: 'stage-race-project', taskId: 'stage-race-task', sessionId: 'stage-race-session', sessionAgent: 'codex', workspace: '/workspace' };
  const baseline = { ...association, approved: true as const, summary: 'Existing approved draft', details: 'Preserve this draft if a later stage becomes stale.', coverage: { status: 'complete' as const, notes: '' }, sources: [] };
  const draft = { ...baseline, summary: 'Must not stage after archive', details: 'The transition won the race.' };
  try {
    await client.connect();
    await client.call('register-project', { id: association.projectId, name: 'Stage race' });
    await client.call('task-create', { projectId: association.projectId, id: association.taskId, objective: 'Capture stage race' });
    await client.call('session-associate', association);
    delete process.env.MEMORIES_TEST_CAPTURE_STAGE_MARKER;
    delete process.env.MEMORIES_TEST_CAPTURE_STAGE_RELEASE;
    await runCapture('stage', root, baseline);
    process.env.MEMORIES_TEST_CAPTURE_STAGE_MARKER = marker;
    process.env.MEMORIES_TEST_CAPTURE_STAGE_RELEASE = release;
    const staging = runCapture('stage', root, draft);
    const deadline = Date.now() + 3_000;
    while (!existsSync(marker) && Date.now() < deadline) await delay(10);
    assert.equal(existsSync(marker), true, 'capture has read the active briefing and paused before writing');
    const concurrentStage = runCapture('stage', root, { ...draft, summary: 'Concurrent newer stage' });
    await delay(30);
    await client.call('project-archive', { projectId: association.projectId });
    writeFileSync(release, 'continue', { mode: 0o600 });
    await assert.rejects(staging, /archived|lifecycle|association changed/u);
    await assert.rejects(concurrentStage, /archived/u);
    const [draftFile] = readdirSync(join(root, 'capture-drafts')).filter((entry) => entry.endsWith('.json'));
    assert.ok(draftFile);
    assert.equal(JSON.parse(readFileSync(join(root, 'capture-drafts', draftFile), 'utf8')).summary, baseline.summary,
      'a failed stale stage restores the prior approved draft and cannot clobber a concurrent stage');
  } finally {
    client.close();
    if (previous.marker === undefined) delete process.env.MEMORIES_TEST_CAPTURE_STAGE_MARKER;
    else process.env.MEMORIES_TEST_CAPTURE_STAGE_MARKER = previous.marker;
    if (previous.release === undefined) delete process.env.MEMORIES_TEST_CAPTURE_STAGE_RELEASE;
    else process.env.MEMORIES_TEST_CAPTURE_STAGE_RELEASE = previous.release;
    rmSync(root, { recursive: true, force: true });
  }
});

test('capture drafts and legacy saves from before a root change stay stale after reassociation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-capture-root-change-'));
  const repository = join(root, 'repository');
  const linkedWorktree = join(root, 'linked-worktree');
  mkdirSync(repository);
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['config', 'user.name', 'Memories test'], { cwd: repository });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repository });
  writeFileSync(join(repository, 'README.md'), 'fixture');
  execFileSync('git', ['add', 'README.md'], { cwd: repository });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: repository });
  execFileSync('git', ['branch', '-M', 'main'], { cwd: repository });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', linkedWorktree], { cwd: repository });
  const dataRoot = join(root, 'data');
  const client = new SharedCoreClient(dataRoot);
  const association = { projectId: 'root-change-project', taskId: 'root-change-task', sessionId: 'root-change-session', sessionAgent: 'codex', workspace: '/workspace' };
  const draft = { ...association, approved: true, summary: 'Before root change', details: 'Must not deliver after reassociation.', coverage: { status: 'complete', notes: '' }, sources: [] };
  const event = { hook_event_name: 'Stop', stop_hook_active: false, session_id: association.sessionId, cwd: association.workspace };
  try {
    await client.connect();
    await client.call('register-project', { id: association.projectId, name: 'Root change fixture', gitRoot: repository });
    await client.call('task-create', { projectId: association.projectId, id: association.taskId, objective: 'Reject stale capture after root change' });
    await client.call('session-associate', association);
    await runCapture('stage', dataRoot, draft);

    const preview = await client.call('project-update-preview', { projectId: association.projectId, path: linkedWorktree }) as { expectedRevision: string; identity: string | null };
    await client.call('project-update', { projectId: association.projectId, path: linkedWorktree, expectedRevision: preview.expectedRevision, ...(preview.identity ? { expectedIdentity: preview.identity } : {}) });
    await client.call('session-associate', association);
    await assert.rejects(runCapture('codex-stop', dataRoot, event), /lifecycle change/u);
    const legacySave = { ...association, dedupeKey: 'late-root-change-save', summary: 'Late legacy save', details: 'Must include the new lifecycle version.', coverage: { status: 'complete' as const, notes: '' }, sources: [] };
    await assert.rejects(client.call('checkpoint-save', legacySave), /fresh task briefing/u);
    const history = await client.call('task-load', { projectId: association.projectId, taskId: association.taskId }) as { checkpoints: unknown[] };
    assert.equal(history.checkpoints.length, 0, 'stale lifecycle work did not append history');
  } finally { client.close(); rmSync(root, { recursive: true, force: true }); }
});

test('capture staging recovers after a process exits with the stage-lock transaction open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-capture-lock-recovery-'));
  const lockPath = join(root, '.memories-capture-stage-lock.sqlite');
  const client = new SharedCoreClient(root);
  const association = { projectId: 'lock-recovery-project', taskId: 'lock-recovery-task', sessionId: 'lock-recovery-session', sessionAgent: 'codex', workspace: '/workspace' };
  const draft = { ...association, approved: true, summary: 'Recover the stage lock', details: 'SQLite releases abandoned writer locks after process exit.', coverage: { status: 'complete', notes: '' }, sources: [] };
  try {
    await client.connect();
    await client.call('register-project', { id: association.projectId, name: 'Lock recovery' });
    await client.call('task-create', { projectId: association.projectId, id: association.taskId, objective: 'Recover capture staging after a crash' });
    await client.call('session-associate', association);
    const script = `process.umask(0o077); import Database from 'better-sqlite3'; const db = new Database(${JSON.stringify(lockPath)}); db.exec('CREATE TABLE IF NOT EXISTS lock_probe (id INTEGER)'); db.exec('BEGIN IMMEDIATE'); db.prepare('INSERT INTO lock_probe VALUES (1)').run(); process.exit(0);`;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5_000 });
    assert.deepEqual(await runCapture('stage', root, draft), { status: 'staged' });
    const info = statSync(lockPath);
    assert.equal(info.mode & 0o777, 0o600, 'the coordination database remains private');
  } finally { client.close(); rmSync(root, { recursive: true, force: true }); }
});
