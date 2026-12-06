import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import { LineFrameDecoder } from './line-framing.ts';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { z } from 'zod';
import { ensurePrivateDataRoot, linuxProcessGroupMembers, linuxProcessIdentity, MemoriesStore, projectUpdateInput, type AssociateSession, type CreateTask, type LoadTask, type LoadTaskBriefing, type RegisterProject, type SaveCheckpoint, type UpdateCheckpoint, redactExtractionText } from './storage.ts';
import type { RefreshRunner } from './knowledge-store.ts';
import { runExecutorRunner, runMemoryChatRunner } from './executor.ts';
import { deliverCaptureDraft, discardCaptureDraft, stageCaptureDraft } from './capture-drafts.ts';

export const MAX_REQUEST_BYTES = 128_000;
export const MAX_RESPONSE_BYTES = 4_000_000;
const MAX_CLIENTS = 32;
const MAX_INFLIGHT = 64;
const MAX_PENDING_PER_CLIENT = 8;
const MAX_CLIENT_PENDING = 16;
const MAX_CLIENT_PENDING_BYTES = 1_000_000;
const MAX_OUTBOUND_BYTES_PER_CLIENT = 4_000_000;
const STARTUP_MS = 5_000;
const REQUEST_MS = 10_000;
const CHAT_REQUEST_MS = 190_000;
const idleMs = 1_000;
const IPC_PROTOCOL_VERSION = 1;
const cliEntrypoint = () => fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './cli.ts' : './cli.js', import.meta.url));
const CoreIdentitySchema = z.object({ protocolVersion: z.literal(IPC_PROTOCOL_VERSION), coreId: z.string().uuid(), pid: z.number().int(), dataRoot: z.string() }).strict();
const ChatRunnerMetadataSchema = z.object({ pid: z.number().int().min(2), startTime: z.string().min(1).max(100), attemptId: z.string().regex(/^chat_[a-f0-9-]{36}$/u) }).strict();
const idSchema = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const RequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('identity') }).strict(),
  z.object({ op: z.literal('register-project'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('project-list'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('project-preview'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('project-register'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('project-update-preview'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('project-update'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('project-archive'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('project-restore'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('project-restore-preview'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('task-create'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('session-associate'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('checkpoint-save'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('checkpoint-update'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('capture-stage'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('capture-discard'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('capture-deliver'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('task-load'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('task-briefing'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('executor-configure'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('executor-disable') }).strict(),
  z.object({ op: z.literal('extraction-enqueue'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('extraction-inspect'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('extraction-retry'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('extraction-delete'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('refresh-provider-configure'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('refresh-provider-disable'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('refresh-configure'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('refresh-enqueue'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('refresh-inspect'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('refresh-retry'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('knowledge-inspect'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('knowledge-search'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('knowledge-review'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('browser-projects'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('browser-project'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('browser-tasks'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('browser-task'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('browser-knowledge'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('browser-search'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('browser-review-resolve'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('browser-chat'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('cancel'), requestId: z.string().uuid() }).strict(),
  z.object({ op: z.literal('ack'), responseId: z.string().uuid() }).strict(),
]);
type Request = z.infer<typeof RequestSchema>;
type CoreResponse = { id: string; ok: true; result: unknown } | { id: string; ok: false; error: { code: string; message: string } };

export function parseCoreIdentity(value: unknown, expectedDataRoot: string): z.infer<typeof CoreIdentitySchema> {
  const identity = CoreIdentitySchema.parse(value);
  if (identity.dataRoot !== expectedDataRoot) throw new Error('Core endpoint identity does not match configured data root');
  return identity;
}

function readChatRunnerMetadata(path: string): z.infer<typeof ChatRunnerMetadataSchema> | null {
  if (!existsSync(path)) return null;
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || (metadata.mode & 0o600) !== 0o600 ||
      (process.getuid && metadata.uid !== process.getuid())) throw new Error('Chat ownership metadata is not a private regular file');
  return ChatRunnerMetadataSchema.parse(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

function paths(root: string): { root: string; dir: string; socket: string; lock: string } {
  const canonical = realpathSync(resolve(root));
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  const dir = join('/tmp', `memories-${process.getuid?.() ?? 'user'}`);
  let created = false;
  try { mkdirSync(dir, { mode: 0o700 }); created = true; }
  catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error; }
  if (created) chmodSync(dir, 0o700);
  const directoryInfo = lstatSync(dir);
  const directoryMode = directoryInfo.mode & 0o777;
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() ||
      (process.getuid && directoryInfo.uid !== process.getuid()) || (directoryMode & 0o077) !== 0 || (directoryMode & 0o700) !== 0o700) {
    throw new Error(`Shared-core endpoint directory must be a current-user-owned private directory: ${dir}`);
  }
  return { root: canonical, dir, socket: join(dir, `${digest}.sock`), lock: join(canonical, '.memories-core-owner.sqlite') };
}

function classify(error: unknown): { code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const code = message.includes('Unknown project') || message.includes('Unknown task') || message.includes('not actively associated') || message.includes('not associated with task') ? 'scope_error' :
    message.includes('already exists') || message.includes('already in use') ? 'conflict' :
      error instanceof z.ZodError ? 'invalid_input' : 'application_error';
  return { code, message };
}

async function withInvocationGate<T>(dataRoot: string, operation: () => T | Promise<T>): Promise<T> {
  const gate = new Database(join(dataRoot, '.memories-invocation-gate.sqlite'));
  gate.pragma('busy_timeout = 0');
  let locked = false;
  try {
    const deadline = Date.now() + 10_000;
    while (!locked) {
      try { gate.exec('BEGIN IMMEDIATE'); locked = true; }
      catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code !== 'SQLITE_BUSY' && code !== 'SQLITE_LOCKED') throw error;
        if (Date.now() >= deadline) throw new Error('Another core operation did not finish in time; retry the request.');
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      }
    }
    const result = await operation();
    gate.exec('COMMIT');
    locked = false;
    return result;
  } catch (error) {
    try { if (locked) gate.exec('ROLLBACK'); } catch { /* Gate close releases an interrupted transaction. */ }
    throw error;
  } finally { gate.close(); }
}

async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (linuxProcessGroupMembers(pid).length === 0) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return linuxProcessGroupMembers(pid).length === 0;
}

function writeLine(socket: Socket, value: unknown, outbound: Map<Socket, { bytes: number; responses: Map<string, number> }>, clients: Set<Socket>): void {
  if (socket.destroyed || !socket.writable || !clients.has(socket)) return;
  const line = `${JSON.stringify(value)}\n`;
  const bytes = Buffer.byteLength(line);
  const id = (value as { id?: unknown }).id;
  if (typeof id !== 'string') { socket.destroy(new Error('Core response is missing its request ID')); return; }
  const state = outbound.get(socket) ?? { bytes: 0, responses: new Map<string, number>() };
  if (bytes > MAX_RESPONSE_BYTES || state.bytes + bytes > MAX_OUTBOUND_BYTES_PER_CLIENT || socket.writableLength + bytes > MAX_OUTBOUND_BYTES_PER_CLIENT) {
    if (process.env.MEMORIES_TEST_OUTBOUND_TRACE_FILE) writeFileSync(process.env.MEMORIES_TEST_OUTBOUND_TRACE_FILE, JSON.stringify({ prior: state.bytes, bytes, writableLength: socket.writableLength, rejected: true, id }), { mode: 0o600 });
    socket.destroy(new Error('Core client exceeded outbound IPC limit'));
    return;
  }
  state.bytes += bytes;
  state.responses.set(id, bytes);
  outbound.set(socket, state);
  socket.write(line);
}

function listen(server: ReturnType<typeof createServer>, socketPath: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(socketPath, () => { server.removeListener('error', onError); resolvePromise(); });
  });
}

type Probe = 'accepting' | 'refused' | 'unknown';
function probe(socketPath: string, timeoutMs: number): Promise<Probe> {
  return new Promise((done) => {
    const socket = connect(socketPath);
    let ended = false;
    const finish = (value: Probe) => { if (ended) return; ended = true; clearTimeout(timer); socket.destroy(); done(value); };
    const timer = setTimeout(() => finish('unknown'), timeoutMs);
    socket.once('connect', () => finish('accepting'));
    socket.once('error', (error) => finish((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'refused' : 'unknown'));
  });
}

async function runCore(root: string): Promise<void> {
  if (process.platform !== 'linux') throw new Error('The shared core currently supports Linux only');
  const endpoint = paths(ensurePrivateDataRoot(root));
  const ownerExisted = existsSync(endpoint.lock);
  if (ownerExisted) {
    const existingOwner = lstatSync(endpoint.lock);
    const existingMode = existingOwner.mode & 0o777;
    if (!existingOwner.isFile() || existingOwner.isSymbolicLink() ||
        (process.getuid && existingOwner.uid !== process.getuid()) || (existingMode & 0o077) !== 0 || (existingMode & 0o600) !== 0o600) {
      throw new Error(`Shared-core ownership file must be a current-user-owned private file: ${endpoint.lock}`);
    }
  }
  const owner = new Database(endpoint.lock);
  if (!ownerExisted) chmodSync(endpoint.lock, 0o600);
  const ownerInfo = lstatSync(endpoint.lock);
  const ownerMode = ownerInfo.mode & 0o777;
  if (!ownerInfo.isFile() || ownerInfo.isSymbolicLink() ||
      (process.getuid && ownerInfo.uid !== process.getuid()) || (ownerMode & 0o077) !== 0 || (ownerMode & 0o600) !== 0o600) {
    owner.close();
    throw new Error(`Shared-core ownership file must be a current-user-owned private file: ${endpoint.lock}`);
  }
  owner.pragma('busy_timeout = 100');
  const electionDeadline = Date.now() + 4_000;
  let acquired = false;
  while (!acquired) {
    try { owner.exec('BEGIN IMMEDIATE'); acquired = true; }
    catch (error) {
      if (!(error instanceof Error) || !/busy|locked/i.test(error.message)) { owner.close(); throw error; }
      if (await probe(endpoint.socket, 150) === 'accepting') { owner.close(); process.exit(17); }
      if (Date.now() >= electionDeadline) { owner.close(); process.exit(18); }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
    }
  }

  let store: MemoriesStore;
  try { store = new MemoriesStore(endpoint.root); }
  catch (error) {
    try { owner.exec('ROLLBACK'); } catch { /* The ownership transaction may already have been released. */ }
    owner.close();
    throw error;
  }
  const instanceId = randomUUID();
  const clients = new Set<Socket>();
  const cancelled = new Set<string>();
  const activeRequests = new Set<string>();
  const pendingBySocket = new Map<Socket, number>();
  const outboundBySocket = new Map<Socket, { bytes: number; responses: Map<string, number> }>();
  let inflight = 0;
  let closing = false;
  let workerActive = false;
  let workerUnsafe = false;
  let activeRunner: ChildProcess | undefined;
  let activeChatRunner: ChildProcess | undefined;
  let activeChatRunnerStartTime: string | null = null;
  let activeChatRunnerAttemptId: string | null = null;
  let activeRunnerScope: { refreshProjectId?: string; attemptId: string } | undefined;
  let activeRunnerStartTime: string | null = null;
  let serverClosed = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const writePeerStats = () => {
    const file = process.env.MEMORIES_TEST_PEER_STATS_FILE;
    if (file) writeFileSync(file, JSON.stringify({ clients: clients.size, pending: [...pendingBySocket.values()].reduce((sum, count) => sum + count, 0), outboundPeers: outboundBySocket.size, activeRequests: activeRequests.size, inflight }), { mode: 0o600 });
  };
  const finalizeStop = () => {
    if (!closing || !serverClosed || inflight || workerActive || activeRunner || activeChatRunner) return;
    try { unlinkSync(endpoint.socket); } catch { /* stale endpoint recovery handles missing sockets */ }
    try { owner.exec('ROLLBACK'); } catch { /* SQLite releases this lock on process exit too. */ }
    owner.close(); store.close();
    process.exit(0);
  };
  const stop = () => {
    if (closing) return;
    closing = true;
    if (idle) clearTimeout(idle);
    server.close(() => { serverClosed = true; finalizeStop(); });
    if (activeRunner?.pid) { try { process.kill(-activeRunner.pid, 'SIGTERM'); } catch { /* Process group already exited. */ } }
    if (activeChatRunner?.pid) { try { process.kill(-activeChatRunner.pid, 'SIGTERM'); } catch { /* Process group already exited. */ } }
    for (const client of clients) client.destroy();
  };
  const scheduleIdle = () => {
    if (closing || workerUnsafe || clients.size || inflight || workerActive || (store.queuedExtractionExists() || store.knowledge.queued())) return;
    if (idle) clearTimeout(idle);
    idle = setTimeout(stop, idleMs);
  };
  const server = createServer((socket) => {
    if (clients.size >= MAX_CLIENTS) { socket.destroy(); return; }
    clients.add(socket);
    writePeerStats();
    if (idle) clearTimeout(idle);
    const frames = new LineFrameDecoder(MAX_REQUEST_BYTES);
    pendingBySocket.set(socket, 0);
    writePeerStats();
    socket.on('data', (chunk: Buffer) => {
      try { frames.push(chunk, (frame) => {
        if (!frame.length || socket.destroyed || !clients.has(socket)) return;
        const line = frame.toString('utf8');
        const pendingForSocket = pendingBySocket.get(socket) ?? 0;
        if (inflight >= MAX_INFLIGHT || pendingForSocket >= MAX_PENDING_PER_CLIENT) { socket.destroy(); return; }
        pendingBySocket.set(socket, pendingForSocket + 1);
        void handle(socket, line);
      }); } catch { socket.destroy(); }
    });
    socket.on('error', () => { socket.destroy(); });
    socket.on('close', () => {
      clients.delete(socket);
      pendingBySocket.delete(socket);
      outboundBySocket.delete(socket);
      writePeerStats();
      scheduleIdle();
    });
  });
  const queueExtractionWorker = () => {
    if (closing || workerUnsafe || workerActive || !(store.queuedExtractionExists() || store.knowledge.queued())) return;
    workerActive = true;
    if (idle) clearTimeout(idle);
    void (async () => {
      try {
        let preferRefresh: boolean = true;
        while (!closing) {
          let claimed: ReturnType<MemoriesStore['claimExtraction']> = preferRefresh ? null : store.claimExtraction();
          const refreshed: boolean | RefreshRunner = !claimed && store.knowledge.queued() && await store.knowledge.runNext();
          const refresh: RefreshRunner | null = typeof refreshed === 'object' ? refreshed : null;
          if (!refresh && !claimed && !closing) claimed = store.claimExtraction();
          if (!refresh && !claimed) {
            if (refreshed && !closing) continue;
            break;
          }
          preferRefresh = !refresh;
          const jobId = refresh?.jobId ?? String(claimed!.job.id);
          const projectId = refresh?.projectId ?? String(claimed!.job.projectId);
          const attemptId = refresh?.attemptId ?? claimed!.attemptId;
          const runnerArgs = refresh ? ['refresh', 'refresh'] : [String(claimed!.job.taskId), String(claimed!.job.checkpointId)];
          const fail = (message: string, uncertain = false) => refresh
            ? store.knowledge.failProvider(jobId, attemptId, message, uncertain)
            : store.failExtraction(jobId, attemptId, message, uncertain);
          if (closing && refresh) { fail('Core is shutting down'); break; }
          let child: ChildProcess;
          try {
            child = spawn(process.execPath, ['--experimental-strip-types', cliEntrypoint(), 'executor-runner', endpoint.root,
              jobId, attemptId, projectId, ...runnerArgs], { detached: true, stdio: 'ignore', env: process.env });
          } catch (error) {
            fail(error instanceof Error ? error.message : 'Could not start executor runner');
            continue;
          }
          activeRunner = child;
          activeRunnerScope = refresh ? { refreshProjectId: projectId, attemptId } : { attemptId };
          const runnerPid = child.pid;
          const runnerStartTime = runnerPid ? linuxProcessIdentity(runnerPid) : null;
          activeRunnerStartTime = runnerStartTime;
          const runnerClosed = new Promise<void>((resolvePromise) => {
            child.once('error', () => resolvePromise());
            child.once('close', () => resolvePromise());
          });
          if (!runnerPid || !runnerStartTime) {
            child.kill('SIGKILL');
            await runnerClosed;
            fail('Could not establish executor runner identity before provider invocation');
            activeRunner = undefined; activeRunnerStartTime = null; activeRunnerScope = undefined;
            continue;
          }
          try {
            if (refresh) store.knowledge.setRunner(attemptId, runnerPid, runnerStartTime);
            else store.setAttemptRunner(attemptId, runnerPid, runnerStartTime);
          }
          catch (error) {
            try { process.kill(-runnerPid, 'SIGTERM'); } catch { /* Runner may already have exited. */ }
            await runnerClosed;
            if (linuxProcessGroupMembers(runnerPid).length > 0) {
              try { store.terminateOrphanRunner(runnerPid, runnerStartTime); }
              catch { workerUnsafe = true; throw error; }
            }
            fail('Could not persist executor ownership before provider invocation');
            activeRunner = undefined; activeRunnerStartTime = null; activeRunnerScope = undefined;
            continue;
          }
          await runnerClosed;
          if (linuxProcessGroupMembers(runnerPid).length > 0) {
            try { store.terminateOrphanRunner(runnerPid, runnerStartTime); }
            catch (error) { workerUnsafe = true; throw error; }
          }
          try { store.cleanupAttemptArtifacts(attemptId); }
          catch (error) { workerUnsafe = true; throw error; }
          if (refresh) store.knowledge.clearRunner(attemptId);
          else store.clearAttemptRunner(attemptId);
          activeRunner = undefined; activeRunnerStartTime = null; activeRunnerScope = undefined;
          const state = refresh
            ? store.knowledge.inspectJob({ projectId, jobId })
            : store.inspectExtraction({ projectId, taskId: claimed!.job.taskId, jobId });
          if (state?.status === 'running') fail('Executor runner exited before recording an outcome', true);
        }
      } catch (error) {
        if (activeRunner?.pid) {
          const pid = activeRunner.pid;
          const startTime = activeRunnerStartTime;
          try {
            if (!startTime) throw new Error('Runner identity is unavailable');
            if (linuxProcessIdentity(pid) === startTime) {
              try { process.kill(-pid, 'SIGTERM'); } catch { /* Runner group already exited. */ }
              const drained = await waitForProcessGroupExit(pid, 1_000);
              if (!drained) {
                try { process.kill(-pid, 'SIGKILL'); } catch { /* Runner group already exited. */ }
                if (!(await waitForProcessGroupExit(pid, 2_000))) throw new Error('Executor process group did not terminate');
              }
            } else store.terminateOrphanRunner(pid, startTime);
            activeRunner = undefined; activeRunnerStartTime = null; activeRunnerScope = undefined;
          } catch { workerUnsafe = true; }
        }
        void error;
      } finally {
        workerActive = false;
        scheduleIdle();
        finalizeStop();
      }
    })();
  };
  const drainActiveExecutorForConsentChange = async () => {
    if (!activeRunner?.pid) return;
    const pid = activeRunner.pid;
    const startTime = activeRunnerStartTime;
    if (!startTime) { workerUnsafe = true; throw new Error('Active executor identity is unavailable; refusing consent revocation without confirmed cleanup'); }
    try {
      if (linuxProcessIdentity(pid) !== startTime) store.terminateOrphanRunner(pid, startTime);
      else process.kill(-pid, 'SIGTERM');
    } catch (error) { workerUnsafe = true; throw error; }
    if (!(await waitForProcessGroupExit(pid, 1_000))) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* Runner group already exited. */ }
      if (!(await waitForProcessGroupExit(pid, 2_000))) {
        workerUnsafe = true;
        throw new Error('Executor process group did not drain after consent revocation');
      }
    }
  };
  const stopActiveExecutorForConsentChange = async (refreshProjectId?: string, allRefresh = false) => {
    if (!activeRunnerScope?.refreshProjectId) return;
    if (!allRefresh && activeRunnerScope.refreshProjectId !== refreshProjectId) return;
    await drainActiveExecutorForConsentChange();
  };
  const stopActiveCheckpointExecutorForConsentChange = async () => {
    if (!activeRunnerScope || activeRunnerScope.refreshProjectId !== undefined) return;
    await drainActiveExecutorForConsentChange();
  };
  const drainActiveChatRunner = async () => {
    if (!activeChatRunner?.pid) return;
    const pid = activeChatRunner.pid;
    const startTime = activeChatRunnerStartTime;
    if (!startTime) { workerUnsafe = true; throw new Error('Active memory chat identity is unavailable; refusing consent revocation without confirmed cleanup'); }
    try { store.terminateOrphanRunner(pid, startTime); }
    catch (error) { workerUnsafe = true; throw error; }
  };
  const handle = async (socket: Socket, line: string) => {
    let id = 'invalid';
    inflight++;
    try {
      const envelope = z.object({ id: z.string().uuid(), request: RequestSchema }).strict().parse(JSON.parse(line) as unknown);
      id = envelope.id;
      const request = envelope.request;
      if (request.op === 'ack') {
        const output = outboundBySocket.get(socket);
        const size = output?.responses.get(request.responseId);
        if (output && size !== undefined) {
          output.responses.delete(request.responseId);
          output.bytes -= size;
          if (output.responses.size === 0) outboundBySocket.delete(socket);
        }
        return;
      }
      if (request.op === 'cancel') {
        if (activeRequests.has(request.requestId)) cancelled.add(request.requestId);
        writeLine(socket, { id, ok: true, result: { cancelled: activeRequests.has(request.requestId) } }, outboundBySocket, clients);
        return;
      }
      activeRequests.add(id);
      if (process.env.MEMORIES_TEST_REQUEST_STARTED_FILE) writeFileSync(process.env.MEMORIES_TEST_REQUEST_STARTED_FILE, id, { mode: 0o600 });
      // Used only by the isolated process-level cancellation fixture. Production defaults to zero.
      const delay = Number(process.env.MEMORIES_TEST_REQUEST_DELAY_MS ?? '0');
      if (request.op !== 'identity' && Number.isFinite(delay) && delay > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(delay, 5_000)));
      if (cancelled.delete(id)) throw Object.assign(new Error('Request cancelled before operation commit'), { code: 'cancelled' });
      let revokeActiveExecutor = false;
      let revokeActiveChat = false;
      let revokeRefreshProjectId: string | undefined;
      let revokeRefreshAll = false;
      const result = await Effect.runPromise(Effect.tryPromise({
        try: async () => {
          const requireActiveProject = (raw: unknown): string => {
            const { projectId } = z.object({ projectId: z.string().trim().min(1).max(120) }).parse(raw);
            if (store.projectArchived(projectId)) throw new Error(`Project ${projectId} is archived; restore it before writing or starting work.`);
            return projectId;
          };
          switch (request.op) {
            case 'identity': return { protocolVersion: IPC_PROTOCOL_VERSION, coreId: instanceId, pid: process.pid, dataRoot: endpoint.root };
            case 'register-project': return withInvocationGate(endpoint.root, () => store.registerProject(request.input as RegisterProject));
            case 'project-list': return store.listProjects(request.input);
            case 'project-preview': return store.previewBrowserProject(request.input);
            case 'project-register': return withInvocationGate(endpoint.root, async () => store.registerBrowserProject(request.input, () => closing || cancelled.has(id)));
            case 'project-update-preview': return withInvocationGate(endpoint.root, () => store.previewProjectUpdate(request.input));
            case 'project-update': return withInvocationGate(endpoint.root, () => {
              if (workerActive) throw new Error('The shared worker is active. Wait for it to finish before changing project settings.');
              const update = projectUpdateInput.parse(request.input);
              const plan = store.previewProjectUpdate({ projectId: update.projectId, ...(update.path ? { path: update.path } : {}), ...(update.branch ? { branch: update.branch } : {}) });
              if (plan.rootChanged && inflight > 1) throw new Error('Other core requests are still in flight. Wait for them to finish before changing the project root.');
              return store.updateProject(request.input);
            });
            case 'project-archive': return withInvocationGate(endpoint.root, () => {
              if (workerActive) throw new Error('The shared worker is active. Wait for it to finish before archiving a project.');
              if (inflight > 1) throw new Error('Other core requests are still in flight. Wait for them to finish before archiving the project.');
              return store.archiveProject(request.input);
            });
            case 'project-restore': return withInvocationGate(endpoint.root, () => store.restoreProject(request.input));
            case 'project-restore-preview': return withInvocationGate(endpoint.root, () => store.previewProjectRestore(request.input));
            case 'task-create': return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.createTask(request.input as CreateTask); });
            case 'session-associate': return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.associateSession(request.input as AssociateSession); });
            case 'checkpoint-save': return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.saveCheckpoint(request.input as SaveCheckpoint); });
            case 'checkpoint-update': return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.updateCheckpoint(request.input as UpdateCheckpoint); });
            case 'capture-stage': return withInvocationGate(endpoint.root, async () => { requireActiveProject(request.input); return stageCaptureDraft(endpoint.root, store, request.input); });
            case 'capture-discard': return withInvocationGate(endpoint.root, () => discardCaptureDraft(endpoint.root, request.input));
            case 'capture-deliver': return withInvocationGate(endpoint.root, () => deliverCaptureDraft(endpoint.root, store, request.input));
            case 'task-load': return store.loadTask(request.input as LoadTask);
            case 'task-briefing': return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.loadTaskBriefing(request.input as LoadTaskBriefing); });
            case 'executor-configure': {
              return withInvocationGate(endpoint.root, () => {
                const priorSelection = store.executorSelection();
                const priorConfiguration = store.executorConfiguration();
                const priorChatGeneration = store.executorAuthorizationGeneration();
                const configured = store.configureExecutor(request.input);
                const selection = store.executorSelection();
                const configuration = store.executorConfiguration();
                revokeActiveExecutor = priorConfiguration?.consentVersion !== configuration?.consentVersion;
                revokeActiveChat = priorChatGeneration !== store.executorAuthorizationGeneration();
                store.knowledge.executorChanged(selection);
                revokeRefreshAll = priorSelection?.selectionVersion !== selection?.selectionVersion;
                return configured;
              });
            }
            case 'executor-disable': {
              return withInvocationGate(endpoint.root, () => {
                revokeActiveExecutor = true;
                revokeActiveChat = true;
                const disabled = store.disableExecutor();
                store.knowledge.executorChanged(null);
                revokeRefreshAll = true;
                return disabled;
              });
            }
            case 'extraction-enqueue': {
              if (workerUnsafe) throw new Error('Executor cleanup is uncertain; queue execution remains fail-closed');
              return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.enqueueExtraction(request.input); });
            }
            case 'extraction-inspect': return store.inspectExtraction(request.input);
            case 'extraction-retry': {
              if (workerUnsafe) throw new Error('Executor cleanup is uncertain; queue execution remains fail-closed');
              return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.retryExtraction(request.input); });
            }
            case 'extraction-delete': return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.deleteExtractionArtifacts(request.input); });
            case 'refresh-provider-configure': return withInvocationGate(endpoint.root, () => {
              requireActiveProject(request.input);
              const configured = store.knowledge.configureProvider(request.input, store.executorSelection());
              if (configured.changed) revokeRefreshProjectId = configured.projectId;
              return configured;
            });
            case 'refresh-provider-disable': return withInvocationGate(endpoint.root, () => {
              requireActiveProject(request.input);
              const disabled = store.knowledge.disableProvider(request.input);
              revokeRefreshProjectId = disabled.projectId;
              return disabled;
            });
            case 'refresh-configure': return withInvocationGate(endpoint.root, () => { requireActiveProject(request.input); return store.knowledge.configure(request.input); });
            case 'refresh-enqueue': {
              if (workerUnsafe) throw new Error('Executor cleanup is uncertain; queue execution remains fail-closed');
              return withInvocationGate(endpoint.root, async () => { requireActiveProject(request.input); return store.knowledge.enqueue(request.input, () => closing || cancelled.has(id)); });
            }
            case 'refresh-inspect': return store.knowledge.inspectJob(request.input);
            case 'refresh-retry': {
              if (workerUnsafe) throw new Error('Executor cleanup is uncertain; queue execution remains fail-closed');
              return withInvocationGate(endpoint.root, async () => { requireActiveProject(request.input); return store.knowledge.retry(request.input, () => closing || cancelled.has(id)); });
            }
            case 'knowledge-inspect': return store.knowledge.inspect(request.input);
            case 'knowledge-search': return store.knowledge.search(request.input);
            case 'knowledge-review': return withInvocationGate(endpoint.root, async () => { requireActiveProject(request.input); return store.knowledge.resolve(request.input, () => closing || cancelled.has(id)); });
            case 'browser-projects': return store.listProjects(request.input);
            case 'browser-project': return store.getProject(request.input);
            case 'browser-tasks': return store.listTasks(request.input);
            case 'browser-task': return store.loadTask(request.input);
            case 'browser-knowledge': return store.knowledge.inspectStored(request.input);
            case 'browser-search': return store.knowledge.searchStored(request.input);
            case 'browser-review-resolve': return withInvocationGate(endpoint.root, async () => { requireActiveProject(request.input); return store.knowledge.resolve(request.input, () => closing || cancelled.has(id)); });
            case 'browser-chat': {
              const input = z.object({ projectId: z.string().min(1).max(120), query: z.string().trim().min(1).max(500), taskId: z.string().min(1).max(120).optional(), allowInference: z.boolean() }).strict().parse(request.input);
              if (input.allowInference) requireActiveProject(input);
              // Bind consent to the globally approved model generation when
              // this request enters the core, before retrieval/preflight work.
              const approvedSelection = input.allowInference ? store.executorSelection() : null;
              const approvedGeneration = input.allowInference ? store.executorAuthorizationGeneration() : null;
              const result = store.knowledge.searchStored({ projectId: input.projectId, query: input.query, ...(input.taskId ? { taskId: input.taskId } : {}) });
              if (!input.allowInference) return { ...result, answer: null, message: 'Retrieved saved-memory matches only. No model was called.' };
              if (!result.matches.length) return { ...result, answer: null, message: 'No matching saved memories were found. No model was called.' };
              if (workerActive || store.queuedExtractionExists() || store.knowledge.queued()) {
                throw new Error('The shared AI worker is busy. Try chat inference after queued extraction and refresh work completes.');
              }
              if (workerUnsafe) throw new Error('Executor cleanup is uncertain; chat inference remains fail-closed');
              workerActive = true;
              if (idle) clearTimeout(idle);
              const selection = approvedSelection;
              const attemptId = `chat_${randomUUID()}`;
              try {
                if (!selection) throw new Error('Configure a global executor before requesting chat inference');
                if (!approvedGeneration) throw new Error('Chat authorization generation is unavailable');
                const records = result.matches.map((item) => item.kind === 'project-section'
                  ? { id: item.id, kind: item.kind, text: item.markdown, citations: (item.citations ?? [item.citation]).map((source) => `${source.path}@${source.commit}`),
                    evidenceState: `${item.verification ?? 'unverified'}; freshness ${item.freshness ?? 'unknown'}` }
                  : item.kind === 'source-observation'
                    ? { id: item.id, kind: item.kind, text: item.markdown, citations: [`${item.path}@${item.citation.commit}`], evidenceState: `${item.verification}; freshness ${item.freshness}` }
                  : { id: item.id, kind: item.kind, text: `${item.summary}\n${item.detailsExcerpt}`, citations: Array.isArray(item.citations)
                    ? item.citations.map((source: unknown) => typeof source === 'object' && source !== null && 'reference' in source ? String(source.reference) : 'unlabeled source') : [],
                    evidenceState: `caller-reported; coverage ${String((item.coverage as { status?: unknown } | undefined)?.status ?? 'unknown')}; freshness historical` });
                const boundedRecords = records.map((record) => ({ ...record, text: redactExtractionText(record.text), citations: record.citations.map(redactExtractionText), evidenceState: redactExtractionText(record.evidenceState) }));
                const answer = await runMemoryChatRunner(endpoint.root, { model: selection.model, authorizationGeneration: approvedGeneration, attemptId,
                  projectId: input.projectId, question: redactExtractionText(input.query), records: boundedRecords },
                  () => closing || cancelled.has(id), (child, chatAttemptId) => {
                    if (!child) return;
                    if (!child.pid) throw new Error('Could not establish memory chat process identity');
                    const startTime = linuxProcessIdentity(child.pid);
                    if (!startTime) throw new Error('Could not establish memory chat process identity');
                    writeFileSync(join(endpoint.root, '.memories-active-chat.json'), JSON.stringify({ pid: child.pid, startTime, attemptId: chatAttemptId }), { mode: 0o600, flag: 'wx' });
                    activeChatRunner = child; activeChatRunnerStartTime = startTime; activeChatRunnerAttemptId = chatAttemptId;
                  });
                return { ...result, answer, message: 'Answer generated from the retrieved saved-memory records. This question and answer are not stored.' };
              } finally {
                let chatDrained = true;
                const registryPath = join(endpoint.root, '.memories-active-chat.json');
                let registeredAttempt: string | null = null;
                try { registeredAttempt = readChatRunnerMetadata(registryPath)?.attemptId ?? null; }
                catch { workerUnsafe = true; chatDrained = false; }
                if (activeChatRunnerAttemptId && activeChatRunnerAttemptId !== attemptId) { workerUnsafe = true; chatDrained = false; }
                if (registeredAttempt && registeredAttempt !== attemptId) { workerUnsafe = true; chatDrained = false; }
                if (chatDrained && activeChatRunnerAttemptId === attemptId && !registeredAttempt) {
                  try {
                    if (!activeChatRunner?.pid || !activeChatRunnerStartTime) throw new Error('Active chat runner identity is unavailable for recovery metadata');
                    writeFileSync(registryPath, JSON.stringify({ pid: activeChatRunner.pid, startTime: activeChatRunnerStartTime, attemptId }), { mode: 0o600, flag: 'wx' });
                    registeredAttempt = attemptId;
                  } catch { workerUnsafe = true; chatDrained = false; }
                }
                if (chatDrained && activeChatRunner?.pid && activeChatRunnerAttemptId === attemptId && linuxProcessGroupMembers(activeChatRunner.pid).length) {
                  try { store.terminateOrphanRunner(activeChatRunner.pid, activeChatRunnerStartTime); }
                  catch { workerUnsafe = true; chatDrained = false; }
                }
                if (chatDrained) {
                  const failureFile = process.env.NODE_TEST_CONTEXT && process.env.MEMORIES_TEST_CHAT_CLEANUP_FAIL_FILE;
                  if (failureFile && existsSync(failureFile)) {
                    try {
                      unlinkSync(failureFile);
                      const artifact = join(endpoint.root, `.memories-extraction-${attemptId}`);
                      mkdirSync(artifact, { mode: 0o700 });
                      writeFileSync(join(artifact, 'synthetic-stale-output'), 'cleanup recovery fixture', { mode: 0o600 });
                      throw new Error('Synthetic chat artifact cleanup failure');
                    } catch { workerUnsafe = true; chatDrained = false; }
                  } else {
                    try { store.cleanupAttemptArtifacts(attemptId); } catch { workerUnsafe = true; chatDrained = false; }
                  }
                  if (chatDrained) {
                    try {
                      const finalRegistry = readChatRunnerMetadata(registryPath);
                      if (finalRegistry?.attemptId === attemptId) unlinkSync(registryPath);
                      else if (finalRegistry) throw new Error('Chat ownership metadata changed before cleanup completed');
                    } catch { workerUnsafe = true; chatDrained = false; }
                  }
                }
                workerActive = false;
                if (chatDrained) { activeChatRunner = undefined; activeChatRunnerStartTime = null; activeChatRunnerAttemptId = null; }
                queueExtractionWorker();
              }
            }
          }
        },
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      }));
      if (revokeActiveExecutor || revokeRefreshProjectId || revokeRefreshAll) await stopActiveExecutorForConsentChange(revokeRefreshProjectId, revokeRefreshAll);
      if (revokeActiveExecutor) await stopActiveCheckpointExecutorForConsentChange();
              if (revokeActiveChat) await drainActiveChatRunner();
      if (request.op === 'extraction-enqueue' || request.op === 'extraction-retry' || request.op === 'refresh-enqueue' || request.op === 'refresh-retry') queueExtractionWorker();
      const checkpointWrite = request.op === 'checkpoint-save' || request.op === 'checkpoint-update';
      const committedKey = checkpointWrite && typeof request.input === 'object' && request.input !== null && 'dedupeKey' in request.input ? request.input.dedupeKey : undefined;
      if (checkpointWrite && process.env.MEMORIES_TEST_COMMITTED_FILE &&
          (process.env.MEMORIES_TEST_COMMITTED_KEY === undefined || committedKey === process.env.MEMORIES_TEST_COMMITTED_KEY)) {
        writeFileSync(process.env.MEMORIES_TEST_COMMITTED_FILE, JSON.stringify(result), { mode: 0o600 });
      }
      const delayKey = process.env.MEMORIES_TEST_RESPONSE_DELAY_KEY;
      const dedupeKey = checkpointWrite && typeof request.input === 'object' && request.input !== null && 'dedupeKey' in request.input ? request.input.dedupeKey : undefined;
      const delayOperation = process.env.MEMORIES_TEST_RESPONSE_DELAY_OP;
      const responseDelay = (delayKey === undefined || dedupeKey === delayKey) && (delayOperation === undefined || delayOperation === request.op)
        ? Number(process.env.MEMORIES_TEST_RESPONSE_DELAY_MS ?? '0') : 0;
      if (request.op !== 'identity' && Number.isFinite(responseDelay) && responseDelay > 0) {
        if (process.env.MEMORIES_TEST_RESPONSE_DELAY_STARTED_FILE) {
          writeFileSync(process.env.MEMORIES_TEST_RESPONSE_DELAY_STARTED_FILE, request.op, { mode: 0o600 });
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(responseDelay, 5_000)));
      }
      writeLine(socket, { id, ok: true, result }, outboundBySocket, clients);
    } catch (error) {
      const parsed = classify(error);
      if (error instanceof Error && 'code' in error && error.code === 'cancelled') parsed.code = 'cancelled';
      writeLine(socket, { id, ok: false, error: parsed }, outboundBySocket, clients);
    } finally {
      activeRequests.delete(id);
      cancelled.delete(id);
      inflight--;
      finalizeStop();
      const currentPending = pendingBySocket.get(socket);
      if (currentPending !== undefined) {
        const pendingForSocket = Math.max(0, currentPending - 1);
        if (pendingForSocket) pendingBySocket.set(socket, pendingForSocket);
        else pendingBySocket.delete(socket);
      }
      scheduleIdle();
      writePeerStats();
    }
  };

  const interruptedPids = [...store.pendingAttemptPids(), ...store.knowledge.pendingRunners()];
  for (const runner of interruptedPids) store.terminateOrphanRunner(runner.pid, runner.startTime);
  const chatRegistry = join(endpoint.root, '.memories-active-chat.json');
  if (existsSync(chatRegistry)) {
    try {
      const runner = readChatRunnerMetadata(chatRegistry);
      if (!runner) throw new Error('Chat ownership metadata disappeared during recovery');
      store.terminateOrphanRunner(runner.pid, runner.startTime);
      store.cleanupAttemptArtifacts(runner.attemptId);
      const confirmed = readChatRunnerMetadata(chatRegistry);
      if (confirmed?.attemptId !== runner.attemptId) throw new Error('Chat ownership metadata changed during recovery');
      unlinkSync(chatRegistry);
    } catch (error) {
      try { owner.exec('ROLLBACK'); } catch { /* startup ownership transaction is released on close */ }
      owner.close(); store.close();
      throw new Error(`Memory chat process recovery is uncertain; refusing to start another worker: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const executorLock = new Database(join(endpoint.root, '.memories-executor-lock.sqlite'));
  executorLock.pragma('busy_timeout = 100');
  let executorLockHeld = false;
  try {
    executorLock.exec('BEGIN IMMEDIATE');
    executorLockHeld = true;
    store.recoverExtractionJobs();
    store.knowledge.recover((attemptId) => store.cleanupAttemptArtifacts(attemptId));
    executorLock.exec('COMMIT');
    executorLockHeld = false;
  } catch (error) {
    if (executorLockHeld) { try { executorLock.exec('ROLLBACK'); } catch { /* lock released on close */ } }
    executorLock.close(); store.close(); owner.close();
    throw new Error(`Executor lock is still held by an unconfirmed process; refusing to overlap workers: ${String(error)}`);
  }
  executorLock.close();

  try { await listen(server, endpoint.socket); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') { owner.close(); store.close(); throw error; }
    const existing = await probe(endpoint.socket, 250);
    if (existing !== 'refused') { owner.close(); store.close(); process.exit(17); }
    try {
      unlinkSync(endpoint.socket);
      await listen(server, endpoint.socket);
    } catch (recoveryError) {
      try { owner.exec('ROLLBACK'); } catch { /* The ownership transaction may already have been released. */ }
      owner.close(); store.close();
      throw recoveryError;
    }
  }
  chmodSync(endpoint.socket, 0o600);
  scheduleIdle();
  queueExtractionWorker();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

export class SharedCoreClient {
  readonly #root: string;
  identity: { protocolVersion: number; coreId: string; pid: number; dataRoot: string } | undefined;
  #socket: Socket | undefined;
  #frames = new LineFrameDecoder(MAX_RESPONSE_BYTES);
  #pendingBytes = 0;
  readonly #pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; bytes: number; signal?: AbortSignal; abort?: () => void }>();
  constructor(dataRoot: string) { this.#root = resolve(z.string().trim().min(1).max(4_096).parse(dataRoot)); }

  async connect(): Promise<void> {
    if (process.platform !== 'linux') throw new Error('The shared core currently supports Linux only');
    const endpoint = paths(ensurePrivateDataRoot(this.#root));
    const deadline = Date.now() + STARTUP_MS;
    let lastError: unknown;
    let candidate: ChildProcess | undefined;
    let lastCandidateAt = 0;
    let endpointKnownOccupied = false;
    while (Date.now() < deadline) {
      try {
        const socket = await this.#open(endpoint.socket, Math.min(500, Math.max(50, deadline - Date.now())));
        this.#socket = socket;
        const handshakeTimeout = Math.min(500, Math.max(50, deadline - Date.now()));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const identity = await Promise.race([
          this.call('identity'),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Core identity handshake timed out')), handshakeTimeout); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
        const parsed = parseCoreIdentity(identity, endpoint.root);
        this.identity = parsed;
        return;
      } catch (error) {
        lastError = error;
        this.close();
        if (!candidate && !endpointKnownOccupied && Date.now() - lastCandidateAt >= 500) {
          const spawned = this.#spawnCore(endpoint.root);
          candidate = spawned;
          lastCandidateAt = Date.now();
          spawned.once('exit', (code) => {
            if (candidate !== spawned) return;
            candidate = undefined;
            if (code === 17) endpointKnownOccupied = true;
          });
        }
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    throw new Error(`Unable to connect to shared core within ${STARTUP_MS} ms: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  async call(op: Exclude<Request['op'], 'cancel' | 'ack'>, input?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!this.#socket || this.#socket.destroyed) throw new Error('Core connection is closed');
    if (this.#pending.size >= MAX_CLIENT_PENDING) throw Object.assign(new Error('Shared core client pending request limit exceeded'), { code: 'resource_limit' });
    const request = op === 'identity' || op === 'executor-disable' ? { op } : { op, input };
    const id = randomUUID();
    const line = `${JSON.stringify({ id, request })}\n`;
    const requestBytes = Buffer.byteLength(line);
    if (requestBytes > MAX_REQUEST_BYTES) throw Object.assign(new Error('Shared core request exceeds configured limit'), { code: 'resource_limit' });
    if (this.#pendingBytes + requestBytes > MAX_CLIENT_PENDING_BYTES) throw Object.assign(new Error('Shared core client outbound byte limit exceeded'), { code: 'resource_limit' });
    return await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.#settle(id, new Error('Shared core request timed out'));
        this.#sendCancel(id);
      }, op === 'browser-chat' ? CHAT_REQUEST_MS : REQUEST_MS);
      const abort = signal ? () => {
        this.#sendCancel(id);
      } : undefined;
      if (signal?.aborted) { clearTimeout(timer); reject(new Error('Request cancelled before send')); return; }
      const entry = { resolve: resolvePromise, reject, timer, bytes: requestBytes, ...(signal === undefined ? {} : { signal }), ...(abort === undefined ? {} : { abort }) };
      this.#pending.set(id, entry);
      this.#pendingBytes += requestBytes;
      signal?.addEventListener('abort', abort!, { once: true });
      const socket = this.#socket!;
      socket.write(line);
      if (socket.writableLength > MAX_OUTBOUND_BYTES_PER_CLIENT) socket.destroy(new Error('Core client exceeded outbound IPC limit'));
    });
  }

  close(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.identity = undefined;
    if (socket) socket.destroy();
    for (const id of this.#pending.keys()) this.#settle(id, new Error('Core connection closed'));
  }

  async #open(socketPath: string, timeoutMs: number): Promise<Socket> {
    return await new Promise((resolvePromise, reject) => {
      const socket = connect(socketPath);
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('Core connect timed out')); }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.on('data', (chunk: Buffer) => this.#onData(chunk));
        socket.on('close', () => this.close());
        socket.on('error', (error) => { for (const id of this.#pending.keys()) this.#settle(id, error); });
        resolvePromise(socket);
      });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
  }

  #onData(chunk: Buffer): void {
    try { this.#frames.push(chunk, (frame) => {
      if (!frame.length) return;
      const line = frame.toString('utf8');
      let response: CoreResponse;
      try { response = z.discriminatedUnion('ok', [
        z.object({ id: z.string().uuid(), ok: z.literal(true), result: z.unknown() }),
        z.object({ id: z.string().uuid(), ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
      ]).parse(JSON.parse(line) as unknown); }
      catch { this.close(); return; }
      const pending = this.#pending.get(response.id);
      this.#sendAck(response.id);
      if (pending) {
        this.#pending.delete(response.id); this.#pendingBytes -= pending.bytes; clearTimeout(pending.timer);
        if (pending.signal && pending.abort) pending.signal.removeEventListener('abort', pending.abort);
        if (response.ok) pending.resolve(response.result);
        else pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
      }
    }); } catch { this.close(); }
  }

  #settle(id: string, error: Error): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    this.#pendingBytes -= pending.bytes;
    clearTimeout(pending.timer);
    if (pending.signal && pending.abort) pending.signal.removeEventListener('abort', pending.abort);
    pending.reject(error);
  }

  #sendCancel(id: string): void {
    const socket = this.#socket;
    if (!socket || socket.destroyed) return;
    const line = `${JSON.stringify({ id: randomUUID(), request: { op: 'cancel', requestId: id } })}\n`;
    if (socket.writableLength + Buffer.byteLength(line) <= MAX_OUTBOUND_BYTES_PER_CLIENT) socket.write(line);
  }

  #sendAck(responseId: string): void {
    const socket = this.#socket;
    if (!socket || socket.destroyed) return;
    const line = `${JSON.stringify({ id: randomUUID(), request: { op: 'ack', responseId } })}\n`;
    if (socket.writableLength + Buffer.byteLength(line) <= MAX_OUTBOUND_BYTES_PER_CLIENT) socket.write(line);
  }

  #spawnCore(root: string): ChildProcess {
    const entrypoint = cliEntrypoint();
    const child = spawn(process.execPath, ['--experimental-strip-types', entrypoint, 'core', root], { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    child.on('error', () => undefined);
    return child;
  }
}

export async function runCoreMode(args: string[]): Promise<boolean> {
  if (await runExecutorRunner(args)) return true;
  if (args[0] !== 'core') return false;
  const root = args[1];
  if (!root) throw new Error('Core mode requires a data root');
  await runCore(root);
  return true;
}
