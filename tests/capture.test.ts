import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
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
    const [stagedFile] = readdirSync(join(root, 'capture-drafts'));
    assert.ok(stagedFile);
    const legacyFormat = JSON.parse(readFileSync(join(root, 'capture-drafts', stagedFile), 'utf8')) as Record<string, unknown>;
    delete legacyFormat.lifecycleVersion;
    writeFileSync(join(root, 'capture-drafts', stagedFile), JSON.stringify(legacyFormat), { mode: 0o600 });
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

test('checkpoint-update retry returns its original committed receipt after a lifecycle transition', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-checkpoint-lifecycle-retry-'));
  const client = new SharedCoreClient(root);
  const association = { projectId: 'lifecycle-retry-project', taskId: 'lifecycle-retry-task', sessionId: 'lifecycle-retry-session', sessionAgent: 'codex', workspace: '/workspace' };
  const payload = { ...association, dedupeKey: 'committed-before-archive', summary: 'Committed before archive', details: 'An exact retry returns the original receipt without creating a stale new write.', coverage: { status: 'partial' as const, notes: '' }, sources: [] };
  try {
    await client.connect();
    await client.call('register-project', { id: association.projectId, name: 'Lifecycle retry' });
    await client.call('task-create', { projectId: association.projectId, id: association.taskId, objective: 'Retry a committed receipt' });
    await client.call('session-associate', association);
    const briefing = await client.call('task-briefing', { projectId: association.projectId, taskId: association.taskId, sessionId: association.sessionId }) as { lifecycleVersion: number };
    const committed = await client.call('checkpoint-update', { ...payload, lifecycleVersion: briefing.lifecycleVersion }) as { id: string };
    await client.call('project-archive', { projectId: association.projectId });
    await client.call('project-restore', { projectId: association.projectId });
    await client.call('session-associate', association);
    const retry = await client.call('checkpoint-update', { ...payload, lifecycleVersion: briefing.lifecycleVersion }) as { id: string };
    assert.equal(retry.id, committed.id);
    const history = await client.call('task-load', { projectId: association.projectId, taskId: association.taskId }) as { checkpoints: unknown[] };
    assert.equal(history.checkpoints.length, 1);
  } finally { client.close(); rmSync(root, { recursive: true, force: true }); }
});

test('pre-lifecycle capture drafts remain compatible at generation zero and keep their prior dedupe identity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-capture-legacy-format-'));
  const client = new SharedCoreClient(root);
  const association = { projectId: 'legacy-draft-project', taskId: 'legacy-draft-task', sessionId: 'legacy-draft-session', sessionAgent: 'codex', workspace: '/workspace' };
  const draft = { ...association, approved: true, summary: 'Legacy approved draft', details: 'Preserve the pre-0018 lifecycle format and retry identity.', coverage: { status: 'complete' as const, notes: 'Observed before lifecycle versioning.' }, sources: [] };
  const event = { hook_event_name: 'Stop', stop_hook_active: false, session_id: association.sessionId, cwd: association.workspace };
  try {
    await client.connect();
    await client.call('register-project', { id: association.projectId, name: 'Legacy draft compatibility' });
    await client.call('task-create', { projectId: association.projectId, id: association.taskId, objective: 'Preserve old approved drafts' });
    await client.call('session-associate', association);
    await runCapture('stage', root, draft);
    const [entry] = readdirSync(join(root, 'capture-drafts'));
    assert.ok(entry);
    const file = join(root, 'capture-drafts', entry);
    const legacy = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete legacy.lifecycleVersion;
    writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 });
    const { approved: _approved, ...checkpoint } = legacy;
    const dedupeKey = 'lifecycle-' + createHash('sha256').update(JSON.stringify(checkpoint)).digest('hex');
    const note = 'Lifecycle delivery of an explicitly approved draft. No transcript or later progress captured.';
    const coverage = { status: 'partial' as const, notes: (note + ' ' + draft.coverage.notes).slice(0, 2_000).trim() };
    const priorReceipt = await client.call('checkpoint-update', { ...checkpoint, coverage, dedupeKey }) as { id: string };
    const delivery = await runCapture('codex-stop', root, event) as { status: string; checkpointId: string };
    assert.equal(delivery.status, 'saved');
    assert.equal(delivery.checkpointId, priorReceipt.id, 'a retry retains the original pre-lifecycle deduplication key');
    const undeliveredAssociation = { ...association, sessionId: 'legacy-undelivered-session' };
    await client.call('session-associate', undeliveredAssociation);
    const undelivered = { ...draft, ...undeliveredAssociation, summary: 'Legacy undelivered draft' };
    await runCapture('stage', root, undelivered);
    const undeliveredFile = readdirSync(join(root, 'capture-drafts')).map((name) => join(root, 'capture-drafts', name))
      .find((path) => JSON.parse(readFileSync(path, 'utf8')).sessionId === undeliveredAssociation.sessionId);
    assert.ok(undeliveredFile);
    const undeliveredLegacy = JSON.parse(readFileSync(undeliveredFile, 'utf8')) as Record<string, unknown>;
    delete undeliveredLegacy.lifecycleVersion;
    writeFileSync(undeliveredFile, JSON.stringify(undeliveredLegacy), { mode: 0o600 });
    const undeliveredReceipt = await runCapture('codex-stop', root, {
      ...event, session_id: undeliveredAssociation.sessionId,
    }) as { status: string };
    assert.equal(undeliveredReceipt.status, 'saved', 'an undelivered legacy-format draft remains usable at generation zero');
    const history = await client.call('task-load', { projectId: association.projectId, taskId: association.taskId }) as { checkpoints: unknown[] };
    assert.equal(history.checkpoints.length, 2);
  } finally { client.close(); rmSync(root, { recursive: true, force: true }); }
});

test('capture staging and archive serialize through the authoritative shared-core gate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-capture-stage-race-'));
  const marker = join(root, 'stage-ready');
  const release = join(root, 'stage-release');
  const previous = {
    marker: process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER,
    release: process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE,
  };
  process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER = marker;
  process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE = release;
  writeFileSync(release, 'ready', { mode: 0o600 });
  const client = new SharedCoreClient(root);
  const association = { projectId: 'stage-race-project', taskId: 'stage-race-task', sessionId: 'stage-race-session', sessionAgent: 'codex', workspace: '/workspace' };
  const baseline = { ...association, approved: true as const, summary: 'Existing approved draft', details: 'Preserve this draft if a later stage becomes stale.', coverage: { status: 'complete' as const, notes: '' }, sources: [] };
  const draft = { ...baseline, summary: 'Must not stage after archive', details: 'The transition won the race.' };
  try {
    await client.connect();
    await client.call('register-project', { id: association.projectId, name: 'Stage race' });
    await client.call('task-create', { projectId: association.projectId, id: association.taskId, objective: 'Capture stage race' });
    await client.call('session-associate', association);
    await runCapture('stage', root, baseline);
    unlinkSync(marker);
    unlinkSync(release);
    const staging = runCapture('stage', root, draft);
    const deadline = Date.now() + 3_000;
    while (!existsSync(marker) && Date.now() < deadline) await delay(10);
    assert.equal(existsSync(marker), true, 'capture has published its temporary replacement while holding the shared-core gate');
    const archiving = client.call('project-archive', { projectId: association.projectId });
    await delay(30);
    writeFileSync(release, 'continue', { mode: 0o600 });
    assert.deepEqual(await staging, { status: 'staged' });
    await archiving;
    const [draftFile] = readdirSync(join(root, 'capture-drafts')).filter((entry) => entry.endsWith('.json'));
    assert.ok(draftFile);
    assert.equal(JSON.parse(readFileSync(join(root, 'capture-drafts', draftFile), 'utf8')).summary, draft.summary,
      'archive runs after the completed authoritative stage operation');
  } finally {
    client.close();
    if (previous.marker === undefined) delete process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER;
    else process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER = previous.marker;
    if (previous.release === undefined) delete process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE;
    else process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE = previous.release;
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

test('capture staging recovers the prior approved draft after a crash at publication', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memories-capture-lock-recovery-'));
  const marker = join(root, 'published');
  const release = join(root, 'release');
  const previous = { marker: process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER, release: process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE };
  process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER = marker;
  process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE = release;
  writeFileSync(release, 'baseline', { mode: 0o600 });
  let client = new SharedCoreClient(root);
  const association = { projectId: 'lock-recovery-project', taskId: 'lock-recovery-task', sessionId: 'lock-recovery-session', sessionAgent: 'codex', workspace: '/workspace' };
  const baseline = { ...association, approved: true, summary: 'Keep the prior approved draft', details: 'A crash before publication commit must recover this exact approved content.', coverage: { status: 'complete', notes: '' }, sources: [] };
  const draft = { ...baseline, summary: 'Tentative replacement', details: 'This publication never received a committed stage receipt.' };
  const event = { hook_event_name: 'Stop', stop_hook_active: false, session_id: association.sessionId, cwd: association.workspace };
  try {
    await client.connect();
    await client.call('register-project', { id: association.projectId, name: 'Lock recovery' });
    await client.call('task-create', { projectId: association.projectId, id: association.taskId, objective: 'Recover capture staging after a crash' });
    await client.call('session-associate', association);
    assert.deepEqual(await runCapture('stage', root, baseline), { status: 'staged' });
    unlinkSync(marker);
    unlinkSync(release);
    const staging = runCapture('stage', root, draft);
    const deadline = Date.now() + 3_000;
    while (!existsSync(marker) && Date.now() < deadline) await delay(10);
    assert.equal(existsSync(marker), true, 'the replacement reached the publication boundary');
    const pid = client.identity?.pid;
    assert.ok(pid);
    process.kill(pid, 'SIGKILL');
    await assert.rejects(staging, /closed|socket|core|connect/u);
    client.close();
    delete process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER;
    delete process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE;
    client = new SharedCoreClient(root);
    await client.connect();
    const receipt = await runCapture('codex-stop', root, event);
    assert.equal(receipt.status, 'saved', 'delivery recovers pending publication before reading the draft');
    const history = await client.call('task-load', { projectId: association.projectId, taskId: association.taskId }) as { checkpoints: Array<{ summary: string }> };
    assert.equal(history.checkpoints[0]?.summary, baseline.summary, 'the interrupted replacement did not destroy approved content');
    const [draftFile] = readdirSync(join(root, 'capture-drafts')).filter((entry) => entry.endsWith('.json'));
    assert.ok(draftFile);
    assert.equal(JSON.parse(readFileSync(join(root, 'capture-drafts', draftFile), 'utf8')).summary, baseline.summary);
  } finally {
    client.close();
    if (previous.marker === undefined) delete process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER;
    else process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER = previous.marker;
    if (previous.release === undefined) delete process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE;
    else process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE = previous.release;
    rmSync(root, { recursive: true, force: true });
  }
});
