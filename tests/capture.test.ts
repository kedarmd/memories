import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
