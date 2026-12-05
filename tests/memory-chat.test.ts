import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runMemoryChatRunner } from '../src/executor.ts';
import { randomUUID } from 'node:crypto';
import { linuxProcessGroupMembers, MemoriesStore } from '../src/storage.ts';

test('temporary memory answer sends only selected saved records and filters unsupported citations', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memories-chat-'));
  const executable = join(root, 'fake-codex');
  const promptPath = join(root, 'prompt.json');
  const previous = process.env.MEMORIES_TEST_CODEX_EXECUTABLE;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMORIES_TEST_CODEX_EXECUTABLE;
    else process.env.MEMORIES_TEST_CODEX_EXECUTABLE = previous;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(executable, `#!/usr/bin/env node
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const fs = require('node:fs');
  const output = process.argv[process.argv.indexOf('--output-last-message') + 1];
  fs.writeFileSync(${JSON.stringify(promptPath)}, input, { mode: 0o600 });
  const finish = () => {
    const forgedOnly = input.includes('forged only');
    fs.writeFileSync(output, JSON.stringify({ answer: 'The stored constraint remains active.', citedRecordIds: forgedOnly ? ['invented-id'] : ['checkpoint-1', 'invented-id'], uncertainty: 'The checkpoint is caller-reported.' }), { mode: 0o600 });
  };
  if (input.includes('Cancel the slow answer')) setTimeout(finish, 5000); else finish();
});
`);
  chmodSync(executable, 0o700);
  process.env.MEMORIES_TEST_CODEX_EXECUTABLE = executable;
  const store = new MemoriesStore(root);
  store.registerProject({ id: 'project-a', name: 'Synthetic chat project' });
  store.configureExecutor({ provider: 'codex-cli', model: 'fixture-model', consentCategories: ['checkpoint-text'], enabled: true });
  const selectionVersion = store.executorSelection()!.selectionVersion;
  const authorizationGeneration = store.executorAuthorizationGeneration()!;
  store.close();

  const result = await runMemoryChatRunner(root, { model: 'fixture-model', projectId: 'project-a', authorizationGeneration, attemptId: `chat_${randomUUID()}`, question: 'What is the constraint?', records: [
    { id: 'checkpoint-1', kind: 'task-checkpoint', text: `Keep the parser backward compatible. ${'x'.repeat(2100)} api_key=sk-12345678901234567890`, citations: ['src/parser.ts'] },
  ] }, () => false, () => {});
  assert.deepEqual(result.citedRecordIds, ['checkpoint-1']);
  const prompt = readFileSync(promptPath, 'utf8');
  assert.match(prompt, /Keep the parser backward compatible/);
  assert.match(prompt, /record excerpt omitted/);
  assert.match(prompt, /What is the constraint/);
  assert.doesNotMatch(prompt, /repository source|workspace files|\.env|sk-12345678901234567890/);

  await assert.rejects(runMemoryChatRunner(root, { model: 'fixture-model', projectId: 'project-a', authorizationGeneration, attemptId: `chat_${randomUUID()}`, question: 'forged only', records: [
    { id: 'checkpoint-1', kind: 'task-checkpoint', text: 'The saved evidence does not support an answer.', citations: ['src/parser.ts'] },
  ] }, () => false, () => {}), /inference failed/u);

  const reconfigured = new MemoriesStore(root);
  reconfigured.configureExecutor({ provider: 'codex-cli', model: 'fixture-model', consentCategories: ['checkpoint-text'], enabled: true });
  const nextSelectionVersion = reconfigured.executorSelection()!.selectionVersion;
  const nextAuthorizationGeneration = reconfigured.executorAuthorizationGeneration()!;
  reconfigured.disableExecutor();
  reconfigured.configureExecutor({ provider: 'codex-cli', model: 'fixture-model', consentCategories: ['checkpoint-text'], enabled: true });
  const afterDisableVersion = reconfigured.executorSelection()!.selectionVersion;
  const afterDisableGeneration = reconfigured.executorAuthorizationGeneration()!;
  reconfigured.close();
  assert.equal(nextSelectionVersion, selectionVersion, 'repository-source grants use the stable provider/model identity');
  assert.equal(afterDisableVersion, selectionVersion, 'disable/re-enable does not alter the stable identity of the selected provider/model');
  assert.notEqual(nextAuthorizationGeneration, authorizationGeneration, 'same-model reconfiguration creates a new chat authorization generation');
  assert.notEqual(afterDisableGeneration, nextAuthorizationGeneration, 'disable/re-enable of the same model cannot revive an earlier chat authorization');
  await assert.rejects(runMemoryChatRunner(root, { model: 'fixture-model', projectId: 'project-a', authorizationGeneration, attemptId: `chat_${randomUUID()}`, question: 'stale generation', records: [
    { id: 'checkpoint-1', kind: 'task-checkpoint', text: 'Stale approval must not reach provider.', citations: ['src/parser.ts'] },
  ] }, () => false, () => {}), /inference failed/u);
  assert.doesNotMatch(readFileSync(promptPath, 'utf8'), /stale generation/u);

  let cancelled = false;
  const cancellationAttemptId = `chat_${randomUUID()}`;
  try { unlinkSync(promptPath); } catch { /* No previous prompt is expected. */ }
  let runnerPid: number | undefined;
  const pending = runMemoryChatRunner(root, { model: 'fixture-model', projectId: 'project-a', authorizationGeneration: afterDisableGeneration, attemptId: cancellationAttemptId, question: 'Cancel the slow answer', records: [
    { id: 'checkpoint-1', kind: 'task-checkpoint', text: 'Keep the parser backward compatible.', citations: ['src/parser.ts'] },
  ] }, () => cancelled, (child) => { if (child?.pid) runnerPid = child.pid; });
  const promptDeadline = Date.now() + 5_000;
  while (!existsSync(promptPath) && Date.now() < promptDeadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(existsSync(promptPath), 'the current authorization generation actually reached the fake provider before cancellation');
  setTimeout(() => { cancelled = true; }, 100);
  await assert.rejects(pending, /cancelled/u);
  assert.ok(runnerPid, 'the runner identity was observed');
  assert.deepEqual(linuxProcessGroupMembers(runnerPid!), [], 'cancellation confirms the runner process group is drained');
  assert.equal(existsSync(join(root, `.memories-extraction-${cancellationAttemptId}`)), false, 'cancellation removes the exact attempt artifacts');
});
