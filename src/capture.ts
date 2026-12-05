import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readSync, statSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect } from 'effect';
import { z } from 'zod';
import { MAX_INPUT_BYTES, readStructuredInput } from './cli-input.ts';
import { SharedCoreClient } from './shared-core.ts';
import { defaultDataRoot, ensurePrivateDataRoot, updateCheckpointInput } from './storage.ts';

const identity = z.object({
  sessionId: updateCheckpointInput.shape.sessionId,
  sessionAgent: z.enum(['codex', 'opencode']),
});
const workspace = z.string().min(1).max(2_000).refine((value) => isAbsolute(value) && resolve(value) === value);
const draftInput = updateCheckpointInput.omit({ dedupeKey: true }).extend({
  ...identity.shape, workspace, lifecycleVersion: z.number().int().nonnegative(), approved: z.literal(true),
});
const stageInput = draftInput.omit({ lifecycleVersion: true });
const codexStop = z.object({
  hook_event_name: z.literal('Stop'), session_id: identity.shape.sessionId, cwd: workspace,
  stop_hook_active: z.boolean(),
});
const openCodeSuccess = z.object({
  type: z.literal('session.execution.succeeded'), sessionId: identity.shape.sessionId, workspace,
}).strict();
const briefingSession = z.object({ session: identity.extend({ workspace }), lifecycleVersion: z.number().int().nonnegative() });
const saved = z.object({ status: z.literal('saved'), id: z.string().min(1) });

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function draftPath(dataDir: string, session: z.infer<typeof identity>, create: boolean): string {
  const root = create ? ensurePrivateDataRoot(dataDir) : resolve(dataDir);
  const rootInfo = statSync(root);
  if (!rootInfo.isDirectory() || (rootInfo.mode & 0o777) !== 0o700 || rootInfo.uid !== process.getuid?.()) {
    throw new Error('Capture data root must be private and owned by the current user.');
  }
  const dir = join(root, 'capture-drafts');
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
  }
  const info = lstatSync(dir);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.()) {
    throw new Error('Capture draft directory must be private and owned by the current user.');
  }
  const key = createHash('sha256').update(session.sessionAgent).update('\0').update(session.sessionId).digest('hex');
  return join(dir, key + '.json');
}

async function withCore<T>(dataDir: string, action: (client: SharedCoreClient) => Promise<T>): Promise<T> {
  return Effect.runPromise(Effect.tryPromise(async () => {
    const client = new SharedCoreClient(dataDir);
    try {
      await client.connect();
      return await action(client);
    } finally { client.close(); }
  }));
}

async function stage(dataDir: string, input: unknown) {
  const draft = stageInput.parse(input);
  const { projectId, taskId, sessionId } = draft;
  const briefing = briefingSession.parse(await withCore(dataDir,
    (client) => client.call('task-briefing', { projectId, taskId, sessionId })));
  const { session } = briefing;
  if (session.sessionAgent !== draft.sessionAgent || session.workspace !== draft.workspace) {
    throw new Error('Draft harness and workspace must match the active session association.');
  }
  const serialized = JSON.stringify({ ...draft, lifecycleVersion: briefing.lifecycleVersion });
  if (Buffer.byteLength(serialized) > MAX_INPUT_BYTES) throw new Error('Capture draft exceeds input limit.');
  const target = draftPath(dataDir, draft, true);
  const temporary = target + '.' + randomUUID();
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    try { writeFileSync(descriptor, serialized); }
    finally { closeSync(descriptor); }
    renameSync(temporary, target);
  }
  finally {
    try { unlinkSync(temporary); }
    catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  }
  return { status: 'staged' };
}

async function deliver(dataDir: string, session: z.infer<typeof identity> & { workspace: string }) {
  let descriptor: number;
  try {
    descriptor = openSync(draftPath(dataDir, session, false), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { status: 'skipped', reason: 'no-approved-draft' };
    throw error;
  }
  let draft: z.infer<typeof draftInput>;
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > MAX_INPUT_BYTES || (info.mode & 0o777) !== 0o600 || info.uid !== process.getuid?.()) {
      throw new Error('Capture draft must be a private regular file within the input limit.');
    }
    const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const bytes = readSync(descriptor, buffer, size, buffer.length - size, null);
      if (bytes === 0) break;
      size += bytes;
    }
    if (size > MAX_INPUT_BYTES) throw new Error('Capture draft exceeds input limit.');
    draft = draftInput.parse(JSON.parse(buffer.subarray(0, size).toString('utf8')));
  } finally { closeSync(descriptor); }
  if (session.sessionId !== draft.sessionId || session.sessionAgent !== draft.sessionAgent || session.workspace !== draft.workspace) {
    return { status: 'skipped', reason: 'draft-scope-mismatch' };
  }
  const { approved: _approved, ...checkpoint } = draft;
  const dedupeKey = 'lifecycle-' + createHash('sha256').update(JSON.stringify(checkpoint)).digest('hex');
  const note = 'Lifecycle delivery of an explicitly approved draft. No transcript or later progress captured.';
  const coverage = { status: 'partial', notes: (note + ' ' + draft.coverage.notes).slice(0, 2_000).trim() };
  const receipt = saved.parse(await withCore(dataDir, (client) => client.call('checkpoint-update', {
    ...checkpoint, coverage, dedupeKey,
  })));
  return { status: receipt.status, checkpointId: receipt.id, coverage: 'partial' };
}

export async function runCapture(command: string, dataDir: string, input: unknown) {
  switch (command) {
    case 'stage': return await stage(dataDir, input);
    case 'discard': {
      try { unlinkSync(draftPath(dataDir, identity.strict().parse(input), false)); }
      catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
      return { status: 'discarded' };
    }
    case 'codex-stop': {
      if (process.env.CODEX_THREAD_SOURCE === 'memories-extraction') return { status: 'skipped', reason: 'extraction-session' };
      const event = codexStop.safeParse(input);
      if (!event.success) return { status: 'skipped', reason: 'unsupported-event' };
      if (event.data.stop_hook_active) return { status: 'skipped', reason: 'continued-stop-hook' };
      return await deliver(dataDir, { sessionAgent: 'codex', sessionId: event.data.session_id, workspace: event.data.cwd });
    }
    case 'opencode-success': {
      const event = openCodeSuccess.safeParse(input);
      if (!event.success) return { status: 'skipped', reason: 'unsupported-event' };
      return await deliver(dataDir, { sessionAgent: 'opencode', sessionId: event.data.sessionId, workspace: event.data.workspace });
    }
    default: throw new Error('Usage: capture.ts <stage|discard|codex-stop|opencode-success> [data-dir] < input.json');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const command = process.argv[2] ?? '';
    const result = await runCapture(command, process.argv[3] ?? defaultDataRoot(), await readStructuredInput(undefined, process.stdin));
    const output = command === 'codex-stop'
      ? result.status === 'saved' && 'checkpointId' in result
        ? { systemMessage: `Memories checkpoint ${result.checkpointId} saved with partial coverage.` }
        : {}
      : result;
    process.stdout.write(JSON.stringify(output) + '\n');
  } catch {
    const delivery = process.argv[2] === 'codex-stop' || process.argv[2] === 'opencode-success';
    const reason = delivery
      ? 'Lifecycle save could not be confirmed. Check the task briefing and use manual save if needed.'
      : 'Capture command failed. Check input, active scope, and access to the private data root.';
    process.stderr.write(JSON.stringify({ status: 'failed', reason }) + '\n');
    process.exitCode = 1;
  }
}
