import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { z } from 'zod';
import { MemoriesStore, type CreateTask, type LoadTask, type RegisterProject, type SaveCheckpoint } from './storage.ts';

const MAX_REQUEST = 128_000;
export const MAX_RESPONSE_BYTES = 4_000_000;
const MAX_CLIENTS = 32;
const MAX_INFLIGHT = 64;
const STARTUP_MS = 5_000;
const REQUEST_MS = 10_000;
const idleMs = 1_000;
const IPC_PROTOCOL_VERSION = 1;
const CoreIdentitySchema = z.object({ protocolVersion: z.literal(IPC_PROTOCOL_VERSION), coreId: z.string().uuid(), pid: z.number().int(), dataRoot: z.string() }).strict();
const idSchema = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const RequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('identity') }).strict(),
  z.object({ op: z.literal('register-project'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('task-create'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('checkpoint-save'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('task-load'), input: z.unknown() }).strict(),
  z.object({ op: z.literal('cancel'), requestId: z.string().uuid() }).strict(),
]);
type Request = z.infer<typeof RequestSchema>;
type CoreResponse = { id: string; ok: true; result: unknown } | { id: string; ok: false; error: { code: string; message: string } };

export function parseCoreIdentity(value: unknown, expectedDataRoot: string): z.infer<typeof CoreIdentitySchema> {
  const identity = CoreIdentitySchema.parse(value);
  if (identity.dataRoot !== expectedDataRoot) throw new Error('Core endpoint identity does not match configured data root');
  return identity;
}

function paths(root: string): { root: string; dir: string; socket: string; lock: string } {
  const canonical = realpathSync(resolve(root));
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  const dir = join(tmpdir(), `memories-${process.getuid?.() ?? 'user'}`);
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
  const code = message.includes('Unknown project') || message.includes('Unknown task') ? 'scope_error' :
    message.includes('already exists') || message.includes('already in use') ? 'conflict' :
      error instanceof z.ZodError ? 'invalid_input' : 'application_error';
  return { code, message };
}

function writeLine(socket: Socket, value: unknown): void {
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line) > MAX_RESPONSE_BYTES) { socket.destroy(new Error('Response exceeds configured limit')); return; }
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
  const endpoint = paths(root);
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
  let inflight = 0;
  let closing = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (closing) return;
    closing = true;
    if (idle) clearTimeout(idle);
    server.close(() => {
      try { unlinkSync(endpoint.socket); } catch { /* stale endpoint recovery handles SIGKILL leftovers. */ }
      try { owner.exec('ROLLBACK'); } catch { /* SQLite releases this lock after process exit too. */ }
      owner.close(); store.close();
      process.exit(0);
    });
    for (const client of clients) client.end();
  };
  const scheduleIdle = () => {
    if (closing || clients.size || inflight) return;
    if (idle) clearTimeout(idle);
    idle = setTimeout(stop, idleMs);
  };
  const server = createServer((socket) => {
    if (clients.size >= MAX_CLIENTS) { socket.destroy(); return; }
    clients.add(socket);
    if (idle) clearTimeout(idle);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_REQUEST) { socket.destroy(); return; }
      const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
      for (const line of lines) if (line) {
        if (inflight >= MAX_INFLIGHT) { socket.destroy(); return; }
        void handle(socket, line);
      }
    });
    socket.on('close', () => { clients.delete(socket); scheduleIdle(); });
  });
  const handle = async (socket: Socket, line: string) => {
    let id = 'invalid';
    inflight++;
    try {
      const envelope = z.object({ id: z.string().uuid(), request: RequestSchema }).strict().parse(JSON.parse(line) as unknown);
      id = envelope.id;
      const request = envelope.request;
      if (request.op === 'cancel') {
        if (activeRequests.has(request.requestId)) cancelled.add(request.requestId);
        writeLine(socket, { id, ok: true, result: { cancelled: activeRequests.has(request.requestId) } });
        return;
      }
      activeRequests.add(id);
      // Used only by the isolated process-level cancellation fixture. Production defaults to zero.
      const delay = Number(process.env.MEMORIES_TEST_REQUEST_DELAY_MS ?? '0');
      if (request.op !== 'identity' && Number.isFinite(delay) && delay > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(delay, 5_000)));
      if (cancelled.delete(id)) throw Object.assign(new Error('Request cancelled before operation commit'), { code: 'cancelled' });
      const result = await Effect.runPromise(Effect.try({
        try: () => {
          switch (request.op) {
            case 'identity': return { protocolVersion: IPC_PROTOCOL_VERSION, coreId: instanceId, pid: process.pid, dataRoot: endpoint.root };
            case 'register-project': return store.registerProject(request.input as RegisterProject);
            case 'task-create': return store.createTask(request.input as CreateTask);
            case 'checkpoint-save': return store.saveCheckpoint(request.input as SaveCheckpoint);
            case 'task-load': return store.loadTask(request.input as LoadTask);
          }
        },
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      }));
      const responseDelay = Number(process.env.MEMORIES_TEST_RESPONSE_DELAY_MS ?? '0');
      if (request.op !== 'identity' && Number.isFinite(responseDelay) && responseDelay > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(responseDelay, 5_000)));
      writeLine(socket, { id, ok: true, result });
    } catch (error) {
      const parsed = classify(error);
      if (error instanceof Error && 'code' in error && error.code === 'cancelled') parsed.code = 'cancelled';
      writeLine(socket, { id, ok: false, error: parsed });
    } finally {
      activeRequests.delete(id);
      cancelled.delete(id);
      inflight--;
      scheduleIdle();
    }
  };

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
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

export class SharedCoreClient {
  readonly #root: string;
  identity: { protocolVersion: number; coreId: string; pid: number; dataRoot: string } | undefined;
  #socket: Socket | undefined;
  #buffer = '';
  readonly #pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; signal?: AbortSignal; abort?: () => void }>();
  constructor(dataRoot: string) { this.#root = resolve(z.string().trim().min(1).max(4_096).parse(dataRoot)); }

  async connect(): Promise<void> {
    if (process.platform !== 'linux') throw new Error('The shared core currently supports Linux only');
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    const endpoint = paths(this.#root);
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

  async call(op: Exclude<Request['op'], 'cancel'>, input?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!this.#socket || this.#socket.destroyed) throw new Error('Core connection is closed');
    const request = op === 'identity' ? { op } : { op, input };
    const id = randomUUID();
    return await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error('Shared core request timed out')); }, REQUEST_MS);
      const abort = signal ? () => {
        const socket = this.#socket;
        if (socket && !socket.destroyed) socket.write(`${JSON.stringify({ id: randomUUID(), request: { op: 'cancel', requestId: id } })}\n`);
      } : undefined;
      if (signal?.aborted) { clearTimeout(timer); reject(new Error('Request cancelled before send')); return; }
      const entry = { resolve: resolvePromise, reject, timer, ...(signal === undefined ? {} : { signal }), ...(abort === undefined ? {} : { abort }) };
      this.#pending.set(id, entry);
      signal?.addEventListener('abort', abort!, { once: true });
      this.#socket!.write(`${JSON.stringify({ id, request })}\n`);
    });
  }

  close(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.identity = undefined;
    if (socket) socket.end();
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      if (pending.signal && pending.abort) pending.signal.removeEventListener('abort', pending.abort);
      pending.reject(new Error('Core connection closed'));
      this.#pending.delete(id);
    }
  }

  async #open(socketPath: string, timeoutMs: number): Promise<Socket> {
    return await new Promise((resolvePromise, reject) => {
      const socket = connect(socketPath);
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('Core connect timed out')); }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer); socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => this.#onData(chunk));
        socket.on('close', () => this.close());
        socket.on('error', (error) => { for (const entry of this.#pending.values()) { clearTimeout(entry.timer); entry.reject(error); } this.#pending.clear(); });
        resolvePromise(socket);
      });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    if (Buffer.byteLength(this.#buffer) > MAX_RESPONSE_BYTES) { this.close(); return; }
    const lines = this.#buffer.split('\n'); this.#buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line) continue;
      let response: CoreResponse;
      try { response = z.discriminatedUnion('ok', [
        z.object({ id: z.string().uuid(), ok: z.literal(true), result: z.unknown() }),
        z.object({ id: z.string().uuid(), ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
      ]).parse(JSON.parse(line) as unknown); }
      catch { this.close(); return; }
      const pending = this.#pending.get(response.id);
      if (!pending) continue;
      this.#pending.delete(response.id); clearTimeout(pending.timer);
      if (pending.signal && pending.abort) pending.signal.removeEventListener('abort', pending.abort);
      if (response.ok) pending.resolve(response.result);
      else pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
    }
  }

  #spawnCore(root: string): ChildProcess {
    const entrypoint = fileURLToPath(new URL('./cli.ts', import.meta.url));
    const child = spawn(process.execPath, ['--experimental-strip-types', entrypoint, 'core', root], { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    child.on('error', () => undefined);
    return child;
  }
}

export async function runCoreMode(args: string[]): Promise<boolean> {
  if (args[0] !== 'core') return false;
  const root = args[1];
  if (!root) throw new Error('Core mode requires a data root');
  await runCore(root);
  return true;
}
