import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection, createServer, type Socket } from 'node:net';
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseCoreIdentity, SharedCoreClient } from '../src/shared-core.ts';
import { MemoriesStore } from '../src/storage.ts';

const node = process.execPath;
const clientScript = fileURLToPath(new URL('./mcp-client-process.ts', import.meta.url));
const cliScript = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const mcpScript = fileURLToPath(new URL('../src/mcp.ts', import.meta.url));

test('core identity rejects incompatible IPC protocols and canonical roots', () => {
  const identity = { protocolVersion: 1, coreId: randomUUID(), pid: process.pid, dataRoot: '/synthetic/data-root' };
  assert.equal(parseCoreIdentity(identity, '/synthetic/data-root').protocolVersion, 1);
  assert.throws(() => parseCoreIdentity({ ...identity, protocolVersion: 2 }, '/synthetic/data-root'));
  assert.throws(() => parseCoreIdentity(identity, '/synthetic/other-root'));
});

type ProcessResult = { code: number; stdout: string; stderr: string };
type SavedCheckpoint = { id: string; status: string; verification: string; summary: string; details: string };
type McpClientReport = {
  serverInfo: { name: string; version: string };
  serverCapabilities?: { tools?: unknown; resources?: unknown };
  names: string[];
  identity: { protocolVersion: number; coreId: string; pid: number; dataRoot: string };
  invalidRejected: boolean;
  oversizedRejected: boolean;
  unknownRejected: boolean;
  wrongScope: unknown;
  packet: { checkpoints: Array<{ summary: string }> };
  saved: SavedCheckpoint;
  retried: SavedCheckpoint;
  sharedSaved: SavedCheckpoint;
  sharedPacket: { checkpoints: Array<{ id: string }> };
};
type StructuredTaskLoad = { result: { checkpoints: Array<{ id: string; status: string; summary: string }> } };

function cli(root: string, command: string, value: unknown): Promise<ProcessResult> {
  const child = spawn(node, ['--experimental-strip-types', cliScript, command, '--data-dir', root], { stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(JSON.stringify(value));
  });
}

function startMcpClient(root: string, extraEnv: NodeJS.ProcessEnv = {}): { client: Client; transport: StdioClientTransport } {
  const env = Object.fromEntries(Object.entries({ ...process.env, ...extraEnv }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const transport = new StdioClientTransport({ command: node, args: ['--experimental-strip-types', mcpScript, '--data-dir', root], stderr: 'pipe', env });
  transport.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  const client = new Client({ name: 'cancellation-fixture', version: '1.0.0' });
  return { client, transport };
}

test('independent official MCP clients and CLI share a cold-start core and Stage 1 data', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const root = await mkdtemp(join(tmpdir(), 'memories-stage2-'));
  try {
    const legacy = new MemoriesStore(root);
    legacy.registerProject({ id: 'stage1-project', name: 'Stage 1 synthetic project' });
    legacy.createTask({ id: 'stage1-task', projectId: 'stage1-project', objective: 'Checkpoint created before Stage 2' });
    const legacyReceipt = legacy.saveCheckpoint({
      projectId: 'stage1-project', taskId: 'stage1-task', dedupeKey: 'stage1-key', summary: 'Stage 1 durable receipt',
      details: 'This row was written directly by the accepted Stage 1 storage implementation.', sessionAgent: 'fixture',
      sessionId: 'stage1-session', workspace: '/synthetic/stage1', coverage: { status: 'partial', notes: 'stage1 data' },
      sources: [{ reference: 'legacy.ts', kind: 'file' }],
    });
    legacy.close();

    const one = spawn(node, ['--experimental-strip-types', clientScript, root, 'project-one', 'task-one', 'one'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const two = spawn(node, ['--experimental-strip-types', clientScript, root, 'project-two', 'task-two', 'two'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const capture = (child: ChildProcess) => new Promise<ProcessResult>((resolve, reject) => {
      let stdout = ''; let stderr = '';
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('MCP client process timed out')); }, 20_000);
      child.once('error', reject);
      child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    });
    await delay(250);
    const cliResult = await cli(root, 'register-project', { id: 'project-cli', name: 'Synthetic CLI project' });
    const [resultOne, resultTwo] = await Promise.all([capture(one), capture(two)]);
    assert.equal(resultOne.code, 0, resultOne.stderr);
    assert.equal(resultTwo.code, 0, resultTwo.stderr);
    assert.equal(cliResult.code, 0, cliResult.stderr);
    const a = JSON.parse(resultOne.stdout) as McpClientReport;
    const b = JSON.parse(resultTwo.stdout) as McpClientReport;
    const cliBody = JSON.parse(cliResult.stdout) as { coreIdentity: { pid: number; coreId: string } };
    assert.deepEqual(a.serverInfo, { name: 'memories', version: '0.2.0' });
    assert.ok(a.serverCapabilities?.tools);
    assert.ok(a.serverCapabilities?.resources);
    assert.deepEqual(a.names, ['checkpoint_save', 'register_project', 'task_create', 'task_load']);
    assert.equal(a.identity.coreId, b.identity.coreId);
    assert.equal(a.identity.pid, b.identity.pid);
    assert.equal(a.identity.pid, cliBody.coreIdentity.pid);
    assert.equal(a.identity.coreId, cliBody.coreIdentity.coreId);
    assert.equal(a.identity.protocolVersion, 1);
    assert.equal(a.identity.dataRoot, root);
    assert.equal(a.invalidRejected, true);
    assert.equal(a.oversizedRejected, true);
    assert.equal(a.unknownRejected, true);
    assert.equal(a.wrongScope, null);
    assert.equal(b.wrongScope, null);
    assert.equal(a.packet.checkpoints[0]?.summary, 'summary-one');
    assert.equal(b.packet.checkpoints[0]?.summary, 'summary-two');
    assert.equal(a.retried.summary, 'summary-one');
    assert.equal(b.retried.summary, 'summary-two');
    assert.equal(a.sharedSaved.id, b.sharedSaved.id);
    assert.equal(a.sharedSaved.summary, b.sharedSaved.summary);
    assert.equal(a.sharedPacket.checkpoints.length, 1);
    assert.equal(b.sharedPacket.checkpoints.length, 1);
    assert.equal(a.sharedPacket.checkpoints[0]?.id, b.sharedPacket.checkpoints[0]?.id);
    assert.equal(a.saved.status, 'saved');
    assert.equal(a.saved.verification, 'unverified');

    await delay(1_500); // MCP and CLI transports have disconnected; the shared core exits on its idle timer.
    let originalCoreAlive = true;
    try { process.kill(a.identity.pid, 0); } catch { originalCoreAlive = false; }
    assert.equal(originalCoreAlive, false);
    const [restartOne, restartTwo] = await Promise.all([
      cli(root, 'task-load', { projectId: 'stage1-project', taskId: 'stage1-task' }),
      cli(root, 'task-load', { projectId: 'project-one', taskId: 'task-one' }),
    ]);
    assert.equal(restartOne.code, 0, restartOne.stderr);
    assert.equal(restartTwo.code, 0, restartTwo.stderr);
    const loadedLegacy = JSON.parse(restartOne.stdout) as { result: { checkpoints: Array<{ id: string; summary: string }> } };
    const loadedSaved = JSON.parse(restartTwo.stdout) as { result: { checkpoints: Array<{ summary: string }> } };
    assert.equal(loadedLegacy.result.checkpoints[0]?.id, legacyReceipt.id);
    assert.equal(loadedLegacy.result.checkpoints[0]?.summary, 'Stage 1 durable receipt');
    assert.equal(loadedSaved.result.checkpoints[0]?.summary, 'summary-one');

    const restartStore = new MemoriesStore(root);
    const durableAfterCoreRestart = restartStore.loadTask({ projectId: 'project-two', taskId: 'task-two' });
    assert.equal(durableAfterCoreRestart?.checkpoints[0]?.summary, 'summary-two');
    restartStore.close();
  } finally { await delay(1_050); await rm(root, { recursive: true, force: true }); }
});

test('MCP cancellation is truthful before and after a durable checkpoint commit', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const root = await mkdtemp(join(tmpdir(), 'memories-cancel-'));
  const setup = new MemoriesStore(root);
  setup.registerProject({ id: 'cancel-project', name: 'Cancellation fixture' });
  setup.createTask({ id: 'cancel-task', projectId: 'cancel-project', objective: 'Cancellation outcome' });
  setup.close();
  const openedClients: Client[] = [];
  try {
    const before = startMcpClient(root, { MEMORIES_TEST_REQUEST_DELAY_MS: '250' });
    openedClients.push(before.client);
    await before.client.connect(before.transport);
    const preCommit = new AbortController();
    const beforePromise = before.client.callTool({ name: 'checkpoint_save', arguments: {
      projectId: 'cancel-project', taskId: 'cancel-task', dedupeKey: 'pre-commit', summary: 'must not persist', details: 'cancel before commit',
      sessionAgent: 'fixture', workspace: '/synthetic', coverage: { status: 'partial' }, sources: [],
    } }, undefined, { signal: preCommit.signal });
    setTimeout(() => preCommit.abort(), 40);
    await assert.rejects(beforePromise);
    const preCommitFollowUp = await before.client.callTool({ name: 'task_load', arguments: { projectId: 'cancel-project', taskId: 'cancel-task' } });
    const preCommitPacket = preCommitFollowUp.structuredContent as { result: { checkpoints: unknown[] } };
    assert.equal(preCommitPacket.result.checkpoints.length, 0);
    await before.client.close();
    const checkBefore = new MemoriesStore(root);
    assert.equal(checkBefore.loadTask({ projectId: 'cancel-project', taskId: 'cancel-task' })?.checkpoints.length, 0);
    checkBefore.close();
    await delay(1_050); // Let the first core exit so the response-delay fixture applies to its replacement.

    const after = startMcpClient(root, { MEMORIES_TEST_REQUEST_DELAY_MS: '250', MEMORIES_TEST_RESPONSE_DELAY_MS: '300' });
    openedClients.push(after.client);
    await after.client.connect(after.transport);
    const postCommit = new AbortController();
    const afterPromise = after.client.callTool({ name: 'checkpoint_save', arguments: {
      projectId: 'cancel-project', taskId: 'cancel-task', dedupeKey: 'post-commit', summary: 'durably committed', details: 'cancel response after commit',
      sessionAgent: 'fixture', workspace: '/synthetic', coverage: { status: 'partial' }, sources: [],
    } }, undefined, { signal: postCommit.signal });
    setTimeout(() => postCommit.abort(), 300);
    await assert.rejects(afterPromise);
    assert.equal(postCommit.signal.aborted, true);
    const postCommitFollowUp = await after.client.callTool({ name: 'task_load', arguments: { projectId: 'cancel-project', taskId: 'cancel-task' } });
    const postCommitPacket = postCommitFollowUp.structuredContent as StructuredTaskLoad;
    assert.equal(postCommitPacket.result.checkpoints[0]?.status, 'saved');
    await after.client.close();
    const checkAfter = new MemoriesStore(root);
    const packet = checkAfter.loadTask({ projectId: 'cancel-project', taskId: 'cancel-task' });
    assert.equal(packet?.checkpoints.length, 1);
    assert.equal(packet?.checkpoints[0]?.status, 'saved');
    assert.equal(packet?.checkpoints[0]?.summary, 'durably committed');
    checkAfter.close();
  } finally {
    await Promise.all(openedClients.map(async (client) => { try { await client.close(); } catch { /* already disconnected */ } }));
    await delay(1_050);
    await rm(root, { recursive: true, force: true });
  }
});

test('SIGKILL leaves durable Stage 1 data and simultaneous MCP reconnects elect one replacement core', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const root = await mkdtemp(join(tmpdir(), 'memories-restart-'));
  const store = new MemoriesStore(root);
  store.registerProject({ id: 'restart-project', name: 'Restart fixture' });
  store.createTask({ id: 'restart-task', projectId: 'restart-project', objective: 'Survive abrupt core death' });
  const saved = store.saveCheckpoint({
    projectId: 'restart-project', taskId: 'restart-task', dedupeKey: 'restart-key', summary: 'acknowledged before SIGKILL',
    details: 'durable checkpoint data', sessionAgent: 'fixture', sessionId: 'restart-session', workspace: '/synthetic',
    coverage: { status: 'complete', notes: '' }, sources: [],
  });
  store.close();
  const openedClients: Client[] = [];
  try {
    const first = startMcpClient(root);
    openedClients.push(first.client);
    await first.client.connect(first.transport);
    const firstResource = await first.client.readResource({ uri: 'memories://runtime/identity' });
    const firstContent = firstResource.contents[0];
    const firstIdentity = JSON.parse(firstContent && 'text' in firstContent ? firstContent.text : '{}') as { coreId: string; pid: number };
    const endpoint = join(tmpdir(), `memories-${process.getuid?.() ?? 'user'}`, `${createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)}.sock`);
    assert.equal(lstatSync(endpoint).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(root, '.memories-core-owner.sqlite')).mode & 0o777, 0o600);
    process.kill(firstIdentity.pid, 'SIGKILL');
    let abruptFailureObserved = false;
    try {
      const response = await first.client.callTool({ name: 'task_load', arguments: { projectId: 'restart-project', taskId: 'restart-task' } });
      abruptFailureObserved = Boolean(response.isError);
    } catch { abruptFailureObserved = true; }
    assert.equal(abruptFailureObserved, true);
    await first.client.close();

    const replacementA = startMcpClient(root);
    const replacementB = startMcpClient(root);
    openedClients.push(replacementA.client, replacementB.client);
    await Promise.all([replacementA.client.connect(replacementA.transport), replacementB.client.connect(replacementB.transport)]);
    const [resourceA, resourceB] = await Promise.all([
      replacementA.client.readResource({ uri: 'memories://runtime/identity' }),
      replacementB.client.readResource({ uri: 'memories://runtime/identity' }),
    ]);
    const identityA = JSON.parse(resourceA.contents[0] && 'text' in resourceA.contents[0] ? resourceA.contents[0].text : '{}') as { coreId: string; pid: number };
    const identityB = JSON.parse(resourceB.contents[0] && 'text' in resourceB.contents[0] ? resourceB.contents[0].text : '{}') as { coreId: string; pid: number };
    assert.notEqual(identityA.coreId, firstIdentity.coreId);
    assert.equal(identityA.coreId, identityB.coreId);
    assert.equal(identityA.pid, identityB.pid);
    const [loadedA, loadedB] = await Promise.all([
      replacementA.client.callTool({ name: 'task_load', arguments: { projectId: 'restart-project', taskId: 'restart-task' } }),
      replacementB.client.callTool({ name: 'task_load', arguments: { projectId: 'restart-project', taskId: 'restart-task' } }),
    ]);
    const loadedAContent = loadedA.structuredContent as Record<string, unknown> | undefined;
    const loadedBContent = loadedB.structuredContent as Record<string, unknown> | undefined;
    assert.equal((loadedAContent?.result as { checkpoints: Array<{ id: string }> }).checkpoints[0]?.id, saved.id);
    assert.equal((loadedBContent?.result as { checkpoints: Array<{ id: string }> }).checkpoints[0]?.id, saved.id);
    await replacementA.client.close();
    const survivingClientLoad = await replacementB.client.callTool({ name: 'task_load', arguments: { projectId: 'restart-project', taskId: 'restart-task' } });
    const survivingPacket = survivingClientLoad.structuredContent as StructuredTaskLoad;
    assert.equal(survivingPacket.result.checkpoints[0]?.id, saved.id);
  } finally {
    await Promise.all(openedClients.map(async (client) => { try { await client.close(); } catch { /* already disconnected */ } }));
    await delay(1_050);
    await rm(root, { recursive: true, force: true });
  }
});

test('a slow accepting endpoint is preserved and startup retries remain bounded', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const root = await mkdtemp(join(tmpdir(), 'memories-unresponsive-'));
  const canonicalRoot = realpathSync(root);
  const endpointDir = join(tmpdir(), `memories-${process.getuid?.() ?? 'user'}`);
  try { mkdirSync(endpointDir, { mode: 0o700 }); } catch { /* It is the runtime's private, shared per-user endpoint directory. */ }
  const endpointMode = lstatSync(endpointDir).mode & 0o777;
  assert.equal((endpointMode & 0o077) === 0, true);
  const digest = createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 32);
  const endpoint = join(endpointDir, `${digest}.sock`);
  let accepted = 0;
  const connected: Socket[] = [];
  const slowOwner = createServer((socket) => { accepted++; connected.push(socket); });
  await new Promise<void>((resolvePromise, reject) => {
    slowOwner.once('error', reject);
    slowOwner.listen(endpoint, resolvePromise);
  });
  const client = new SharedCoreClient(root);
  const started = Date.now();
  try {
    await assert.rejects(client.connect(), /within 5000 ms/);
    assert.equal(Date.now() - started < 5_500, true);
    assert.equal(accepted > 0, true);
    const preservationProbe = await new Promise<boolean>((resolvePromise) => {
      const socket = createConnection(endpoint);
      socket.once('connect', () => { socket.destroy(); resolvePromise(true); });
      socket.once('error', () => resolvePromise(false));
    });
    assert.equal(preservationProbe, true);
  } finally {
    client.close();
    for (const socket of connected) socket.destroy();
    await new Promise<void>((resolvePromise) => slowOwner.close(() => resolvePromise()));
    try { unlinkSync(endpoint); } catch { /* Already removed after listener close. */ }
    await rm(root, { recursive: true, force: true });
  }
});

test('shared IPC request and response frame limits close oversized peers safely', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const requestRoot = await mkdtemp(join(tmpdir(), 'memories-large-request-'));
  const requestClient = new SharedCoreClient(requestRoot);
  try {
    await requestClient.connect();
    const oversizedRequest = requestClient.call('task-load', { projectId: 'oversized-project', taskId: 'oversized-task', padding: 'x'.repeat(128_001) });
    await Promise.race([assert.rejects(oversizedRequest), delay(3_000).then(() => { throw new Error('Oversized request did not close its IPC peer promptly'); })]);
  } finally {
    requestClient.close();
    await delay(1_050);
    await rm(requestRoot, { recursive: true, force: true });
  }

  const responseRoot = await mkdtemp(join(tmpdir(), 'memories-large-response-'));
  const canonical = realpathSync(responseRoot);
  const endpointDir = join(tmpdir(), `memories-${process.getuid?.() ?? 'user'}`);
  try { mkdirSync(endpointDir, { mode: 0o700 }); } catch { /* Existing app endpoint directory is verified below. */ }
  const endpointMode = lstatSync(endpointDir).mode & 0o777;
  assert.equal((endpointMode & 0o077) === 0, true);
  const endpoint = join(endpointDir, `${createHash('sha256').update(canonical).digest('hex').slice(0, 32)}.sock`);
  const sockets: Socket[] = [];
  const fakeOwner = createServer((socket) => {
    sockets.push(socket);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      const message = JSON.parse(line) as { id: string; request: { op: string } };
      const result = message.request.op === 'identity'
        ? { protocolVersion: 1, coreId: randomUUID(), pid: process.pid, dataRoot: canonical }
        : 'x'.repeat(4_000_001);
      socket.write(`${JSON.stringify({ id: message.id, ok: true, result })}\n`);
    });
  });
  const boundedClient = new SharedCoreClient(responseRoot);
  try {
    await new Promise<void>((resolvePromise, reject) => {
      fakeOwner.once('error', reject);
      fakeOwner.listen(endpoint, resolvePromise);
    });
    await boundedClient.connect();
    const oversizedResponse = boundedClient.call('task-load', { projectId: 'p', taskId: 't' });
    await Promise.race([assert.rejects(oversizedResponse), delay(3_000).then(() => { throw new Error('Oversized response did not close its IPC peer promptly'); })]);
  } finally {
    boundedClient.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolvePromise) => fakeOwner.close(() => resolvePromise()));
    try { unlinkSync(endpoint); } catch { /* Already removed when listener closed. */ }
    await rm(responseRoot, { recursive: true, force: true });
  }
});
