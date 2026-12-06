import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { MAX_INPUT_BYTES } from './cli-input.ts';
import { ensurePrivateDataRoot, updateCheckpointInput, type MemoriesStore } from './storage.ts';

const identity = z.object({
  sessionId: updateCheckpointInput.shape.sessionId,
  sessionAgent: z.enum(['codex', 'opencode']),
});
const workspace = z.string().min(1).max(2_000).refine((value) => isAbsolute(value) && resolve(value) === value);
const stageInput = updateCheckpointInput.omit({ dedupeKey: true, lifecycleVersion: true }).extend({
  ...identity.shape, workspace, approved: z.literal(true),
}).strict();
const draftSchema = stageInput.extend({ lifecycleVersion: z.number().int().nonnegative().optional() }).strict();
const discardInput = identity.strict();
const deliveryInput = identity.extend({ workspace }).strict();
const briefingSchema = z.object({ session: identity.extend({ workspace }), lifecycleVersion: z.number().int().nonnegative() });
const savedSchema = z.object({ status: z.literal('saved'), id: z.string().min(1) });
const pendingSchema = z.object({ version: z.literal(1), previous: z.string().nullable() }).strict();

type Draft = z.infer<typeof draftSchema>;
type Stage = z.infer<typeof stageInput>;

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function draftPaths(dataDir: string, session: z.infer<typeof identity>, create: boolean) {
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
  const target = join(dir, key + '.json');
  return { dir, target, journal: target + '.pending' };
}

function readPrivateFile(path: string): Buffer | null {
  let descriptor: number;
  try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (errorCode(error) === 'ENOENT') return null; throw error; }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > MAX_INPUT_BYTES * 2 || (info.mode & 0o777) !== 0o600 || info.uid !== process.getuid?.()) {
      throw new Error('Existing capture draft file must be private, regular, and within the input limit.');
    }
    const buffer = Buffer.alloc(info.size);
    let size = 0;
    while (size < buffer.length) {
      const bytes = readSync(descriptor, buffer, size, buffer.length - size, null);
      if (bytes === 0) break;
      size += bytes;
    }
    return buffer.subarray(0, size);
  } finally { closeSync(descriptor); }
}

function syncDirectory(dir: string): void {
  const descriptor = openSync(dir, constants.O_RDONLY);
  try { fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
}

function atomicWrite(path: string, bytes: Buffer | string): void {
  const temporary = path + '.' + randomUUID();
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
  try {
    renameSync(temporary, path);
    syncDirectory(resolve(path, '..'));
  } finally {
    try { unlinkSync(temporary); }
    catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  }
}

function recoverPending(dataDir: string, session: z.infer<typeof identity>): void {
  const paths = draftPaths(dataDir, session, false);
  const bytes = readPrivateFile(paths.journal);
  if (!bytes) return;
  const pending = pendingSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (pending.previous === null) {
    try { unlinkSync(paths.target); }
    catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  } else {
    const previous = Buffer.from(pending.previous, 'base64');
    if (previous.length > MAX_INPUT_BYTES) throw new Error('Pending capture recovery exceeds the input limit.');
    draftSchema.parse(JSON.parse(previous.toString('utf8')));
    atomicWrite(paths.target, previous);
  }
  unlinkSync(paths.journal);
  syncDirectory(paths.dir);
}

async function testPublicationBarrier(): Promise<void> {
  const marker = process.env.MEMORIES_TEST_CAPTURE_PUBLISH_MARKER;
  const release = process.env.MEMORIES_TEST_CAPTURE_PUBLISH_RELEASE;
  if (!marker || !release) return;
  writeFileSync(marker, 'published', { mode: 0o600 });
  const deadline = Date.now() + 5_000;
  while (!existsSync(release) && Date.now() < deadline) await delay(10);
  if (!existsSync(release)) throw new Error('Timed out waiting for capture publication test barrier.');
}

export async function stageCaptureDraft(dataDir: string, store: MemoriesStore, raw: unknown): Promise<{ status: 'staged' }> {
  const input: Stage = stageInput.parse(raw);
  const briefing = briefingSchema.parse(store.loadTaskBriefing({ projectId: input.projectId, taskId: input.taskId, sessionId: input.sessionId }));
  if (briefing.session.sessionAgent !== input.sessionAgent || briefing.session.workspace !== input.workspace) {
    throw new Error('Draft harness and workspace must match the active session association.');
  }
  const draft: Draft = { ...input, lifecycleVersion: briefing.lifecycleVersion };
  const serialized = JSON.stringify(draft);
  if (Buffer.byteLength(serialized) > MAX_INPUT_BYTES) throw new Error('Capture draft exceeds input limit.');
  const paths = draftPaths(dataDir, draft, true);
  recoverPending(dataDir, draft);
  const previous = readPrivateFile(paths.target);
  if (previous) {
    if (previous.length > MAX_INPUT_BYTES) throw new Error('Existing capture draft exceeds the input limit.');
    draftSchema.parse(JSON.parse(previous.toString('utf8')));
  }
  atomicWrite(paths.journal, JSON.stringify({ version: 1, previous: previous?.toString('base64') ?? null }));
  try {
    atomicWrite(paths.target, serialized);
    await testPublicationBarrier();
    unlinkSync(paths.journal);
    syncDirectory(paths.dir);
    return { status: 'staged' };
  } catch (error) {
    recoverPending(dataDir, draft);
    throw error;
  }
}

export function discardCaptureDraft(dataDir: string, raw: unknown): { status: 'discarded' } {
  const session = discardInput.parse(raw);
  let paths: ReturnType<typeof draftPaths>;
  try { paths = draftPaths(dataDir, session, false); }
  catch (error) { if (errorCode(error) === 'ENOENT') return { status: 'discarded' }; throw error; }
  recoverPending(dataDir, session);
  try { unlinkSync(paths.target); }
  catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  return { status: 'discarded' };
}

export function deliverCaptureDraft(dataDir: string, store: MemoriesStore, raw: unknown): { status: 'skipped'; reason: string } | { status: 'saved'; checkpointId: string; coverage: 'partial' } {
  const session = deliveryInput.parse(raw);
  let paths: ReturnType<typeof draftPaths>;
  try { paths = draftPaths(dataDir, session, false); }
  catch (error) { if (errorCode(error) === 'ENOENT') return { status: 'skipped', reason: 'no-approved-draft' }; throw error; }
  recoverPending(dataDir, session);
  const bytes = readPrivateFile(paths.target);
  if (!bytes) return { status: 'skipped', reason: 'no-approved-draft' };
  if (bytes.length > MAX_INPUT_BYTES) throw new Error('Capture draft exceeds input limit.');
  const draft = draftSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (session.sessionId !== draft.sessionId || session.sessionAgent !== draft.sessionAgent || session.workspace !== draft.workspace) {
    return { status: 'skipped', reason: 'draft-scope-mismatch' };
  }
  const { approved: _approved, ...storedCheckpoint } = draft;
  if (store.projectArchived(draft.projectId)) throw new Error(`Project ${draft.projectId} is archived; restore it before delivering capture.`);
  // Generation zero preserves the pre-0018 payload and deduplication identity.
  const { lifecycleVersion: _generation, ...legacyCheckpoint } = storedCheckpoint;
  const checkpoint = draft.lifecycleVersion === undefined || draft.lifecycleVersion === 0 ? legacyCheckpoint : storedCheckpoint;
  const dedupeKey = 'lifecycle-' + createHash('sha256').update(JSON.stringify(checkpoint)).digest('hex');
  const note = 'Lifecycle delivery of an explicitly approved draft. No transcript or later progress captured.';
  const coverage = { status: 'partial' as const, notes: (note + ' ' + draft.coverage.notes).slice(0, 2_000).trim() };
  const receipt = savedSchema.parse(store.updateCheckpoint({ ...checkpoint, coverage, dedupeKey }));
  return { status: receipt.status, checkpointId: receipt.id, coverage: 'partial' };
}

