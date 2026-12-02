import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection, createServer, type Socket } from 'node:net';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, readdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, parseCoreIdentity, SharedCoreClient } from '../src/shared-core.ts';
import { LineFrameDecoder } from '../src/line-framing.ts';
import { MemoriesStore } from '../src/storage.ts';
import { MAX_MCP_FRAME_BYTES } from '../src/runtime-limits.ts';
import { PassThrough } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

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

test('IPC frame limits apply per newline frame across fragments and coalesced batches', () => {
  for (const limit of [MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES]) {
    const makeFrame = (id: string) => {
      const body = Buffer.from(JSON.stringify({ id, ok: true, result: 'valid' }));
      const padding = limit - body.length - 1;
      assert.ok(padding > 0);
      return Buffer.concat([Buffer.alloc(padding, 0x20), body, Buffer.from('\n')]);
    };
    const frames = ['frame-one', 'frame-two', 'frame-three'].map(makeFrame);
    assert.ok(frames.every((frame) => frame.length === limit));
    const decoder = new LineFrameDecoder(limit);
    const received: string[] = [];
    const split = Math.floor(frames[0]!.length / 2);
    decoder.push(frames[0]!.subarray(0, split), (frame) => received.push(frame.toString()));
    // This chunk contains the rest of one fragmented frame and two additional
    // individually valid frames; its aggregate size is far above the limit.
    decoder.push(Buffer.concat([frames[0]!.subarray(split), frames[1]!, frames[2]!]), (frame) => received.push(frame.toString()));
    assert.equal(received.length, 3);
    assert.deepEqual(received.map((frame) => (JSON.parse(frame) as { id: string }).id), ['frame-one', 'frame-two', 'frame-three']);
    assert.throws(() => decoder.push(Buffer.concat([Buffer.alloc(limit, 0x20), Buffer.from('\n')]), () => {}), /IPC frame exceeds/);
  }
});

test('unsafe data roots fail before core or client creates application files', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const parent = await mkdtemp(join(tmpdir(), 'memories-unsafe-parent-'));
  const root = join(parent, 'unsafe-root');
  mkdirSync(root, { mode: 0o700 });
  chmodSync(root, 0o777);
  const originalEntries = readdirSync(root).sort();
  const originalMode = lstatSync(root).mode & 0o777;
  const client = new SharedCoreClient(root);
  t.after(async () => { client.close(); chmodSync(root, 0o700); await rm(parent, { recursive: true, force: true }); });

  await assert.rejects(client.connect(), (error: Error & { code?: string }) => error.code === 'configuration_error' && /Data root must be private/.test(error.message));
  assert.equal(lstatSync(root).mode & 0o777, originalMode);
  assert.deepEqual(readdirSync(root).sort(), originalEntries);
  assert.equal(existsSync(join(root, '.memories-core-owner.sqlite')), false);
  assert.equal(existsSync(join(root, 'memories.sqlite')), false);
  const socket = join('/tmp', `memories-${process.getuid?.() ?? 'user'}`, `${createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)}.sock`);
  assert.equal(existsSync(socket), false);

  const child = spawn(node, ['--experimental-strip-types', cliScript, 'core', root], { stdio: ['ignore', 'pipe', 'pipe'] });
  const outcome = await new Promise<ProcessResult>((resolvePromise, reject) => {
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
  });
  assert.notEqual(outcome.code, 0);
  assert.match(outcome.stderr, /Data root must be private/);
  assert.match(outcome.stderr, /configuration_error/);
  assert.equal(lstatSync(root).mode & 0o777, originalMode);
  assert.deepEqual(readdirSync(root).sort(), originalEntries);
});

test('real MCP clients with different temp environments and a root symlink share one deterministic endpoint', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const parent = await mkdtemp(join(tmpdir(), 'memories-endpoint-'));
  const root = join(parent, 'data');
  const alias = join(parent, 'alias');
  const tempA = join(parent, 'temp-a');
  const tempB = join(parent, 'temp-b');
  mkdirSync(root, { mode: 0o700 }); mkdirSync(tempA, { mode: 0o700 }); mkdirSync(tempB, { mode: 0o700 });
  symlinkSync(root, alias, 'dir');
  const socketPath = join('/tmp', `memories-${process.getuid?.() ?? 'user'}`, `${createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)}.sock`);
  assert.ok(Buffer.byteLength(socketPath) < 108, 'fixed endpoint layout remains within the Linux Unix-domain socket path limit');
  const a = startMcpClient(root, { TMPDIR: tempA, TMP: tempA, TEMP: tempA });
  const b = startMcpClient(alias, { TMPDIR: tempB, TMP: tempB, TEMP: tempB });
  try {
    await a.client.connect(a.transport);
    await b.client.connect(b.transport);
    const identities = await Promise.all([a.client.readResource({ uri: 'memories://runtime/identity' }), b.client.readResource({ uri: 'memories://runtime/identity' })]);
    const values = identities.map((resource) => JSON.parse(resource.contents[0] && 'text' in resource.contents[0] ? resource.contents[0].text : '{}') as { coreId: string; pid: number; dataRoot: string });
    assert.equal(values[0]?.coreId, values[1]?.coreId);
    assert.equal(values[0]?.pid, values[1]?.pid);
    assert.equal(values[0]?.dataRoot, realpathSync(root));
    assert.equal(values[1]?.dataRoot, realpathSync(root));
  } finally {
    await Promise.all([a.client.close(), b.client.close()]);
    await delay(1_050);
    await rm(parent, { recursive: true, force: true });
  }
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
  unassociatedBriefingRejected: boolean;
  wrongAssociationUpdateRejected: boolean;
  packet: { checkpoints: Array<{ summary: string }> };
  briefing: { checkpoints: Array<{ summary: string; sources: Array<{ reference: string; verification: string }> }>; session: { sessionId: string; sessionAgent: string }; omittedCheckpointCount: number; truncated: boolean; limitations: string[] };
  saved: SavedCheckpoint;
  updated: SavedCheckpoint;
  association: { projectId: string; taskId: string; sessionId: string; sessionAgent: string; workspace: string };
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
  let keeper: Client | undefined;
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

    // Start one real adapter as the cold caller and hold it open while independent
    // process clients and the CLI exercise the same running core under test load.
    const coreKeeper = startMcpClient(root);
    keeper = coreKeeper.client;
    await coreKeeper.client.connect(coreKeeper.transport);

    const one = spawn(node, ['--experimental-strip-types', clientScript, root, 'project-one', 'task-one', 'one'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const two = spawn(node, ['--experimental-strip-types', clientScript, root, 'project-two', 'task-two', 'two'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const capture = (child: ChildProcess) => new Promise<ProcessResult>((resolve, reject) => {
      let stdout = ''; let stderr = '';
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`MCP client process timed out; stdout=${stdout}; stderr=${stderr}`)); }, 20_000);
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
    assert.deepEqual(a.names, ['checkpoint_save', 'checkpoint_update', 'register_project', 'session_associate', 'task_briefing', 'task_create', 'task_load']);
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
    assert.equal(a.unassociatedBriefingRejected, true);
    assert.equal(b.unassociatedBriefingRejected, true);
    assert.equal(a.wrongAssociationUpdateRejected, true);
    assert.equal(a.updated.status, 'saved');
    assert.equal(a.updated.summary, 'updated-one');
    assert.ok(a.packet.checkpoints.some((checkpoint) => checkpoint.summary === 'summary-one'));
    assert.ok(a.briefing.checkpoints.some((checkpoint) => checkpoint.summary === 'summary-one'));
    assert.equal(a.briefing.truncated, false);
    assert.equal(a.briefing.session.sessionId, 'session-one');
    assert.equal(a.briefing.session.sessionAgent, 'codex');
    assert.ok(a.briefing.checkpoints.some((checkpoint) => checkpoint.sources.some(({ reference, verification }) => reference === 'synthetic.ts' && verification === 'unverified')));
    assert.match(a.briefing.limitations.join(' '), /not been independently verified/);
    assert.ok(b.packet.checkpoints.some((checkpoint) => checkpoint.summary === 'summary-two'));
    assert.equal(a.retried.summary, 'summary-one');
    assert.equal(b.retried.summary, 'summary-two');
    assert.equal(a.sharedSaved.id, b.sharedSaved.id);
    assert.equal(a.sharedSaved.summary, b.sharedSaved.summary);
    assert.equal(a.sharedPacket.checkpoints.length, 1);
    assert.equal(b.sharedPacket.checkpoints.length, 1);
    assert.equal(a.sharedPacket.checkpoints[0]?.id, b.sharedPacket.checkpoints[0]?.id);
    assert.equal(a.saved.status, 'saved');
    assert.equal(a.saved.verification, 'unverified');
    assert.deepEqual([a.association.sessionAgent, a.association.taskId, a.association.workspace], ['codex', 'task-one', '/synthetic/one']);

    await coreKeeper.client.close();
    keeper = undefined;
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
    assert.ok(loadedSaved.result.checkpoints.some((checkpoint) => checkpoint.summary === 'summary-one'));
    assert.ok(loadedSaved.result.checkpoints.some((checkpoint) => checkpoint.summary === 'updated-one'));

    const restartStore = new MemoriesStore(root);
    const durableAfterCoreRestart = restartStore.loadTask({ projectId: 'project-two', taskId: 'task-two' });
    assert.ok(durableAfterCoreRestart?.checkpoints.some((checkpoint) => checkpoint.summary === 'summary-two'));
    restartStore.close();
  } finally {
    if (keeper) { try { await keeper.close(); } catch { /* already disconnected */ } }
    await delay(1_050);
    await rm(root, { recursive: true, force: true });
  }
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

test('SIGKILL preserves an MCP checkpoint and simultaneous reconnects elect one replacement core', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const root = await mkdtemp(join(tmpdir(), 'memories-restart-'));
  const store = new MemoriesStore(root);
  store.registerProject({ id: 'restart-project', name: 'Restart fixture' });
  store.createTask({ id: 'restart-task', projectId: 'restart-project', objective: 'Survive abrupt core death' });
  store.close();
  const openedClients: Client[] = [];
  try {
    const committedFile = join(root, 'commit-marker.json');
    const first = startMcpClient(root, { MEMORIES_TEST_RESPONSE_DELAY_MS: '5000', MEMORIES_TEST_RESPONSE_DELAY_KEY: 'restart-key', MEMORIES_TEST_COMMITTED_FILE: committedFile, MEMORIES_TEST_COMMITTED_KEY: 'restart-key' });
    openedClients.push(first.client);
    await first.client.connect(first.transport);
    const firstResource = await first.client.readResource({ uri: 'memories://runtime/identity' });
    const firstContent = firstResource.contents[0];
    const firstIdentity = JSON.parse(firstContent && 'text' in firstContent ? firstContent.text : '{}') as { coreId: string; pid: number };
    const endpoint = join('/tmp', `memories-${process.getuid?.() ?? 'user'}`, `${createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)}.sock`);
    assert.equal(lstatSync(endpoint).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(root, '.memories-core-owner.sqlite')).mode & 0o777, 0o600);

    const acknowledged = await first.client.callTool({ name: 'checkpoint_save', arguments: {
      projectId: 'restart-project', taskId: 'restart-task', dedupeKey: 'acknowledged-before-kill', summary: 'acknowledged checkpoint before SIGKILL',
      details: 'The MCP caller received a saved receipt before the owning core was killed.', sessionAgent: 'fixture', sessionId: 'acknowledged-session', workspace: '/synthetic',
      coverage: { status: 'complete', notes: 'acknowledged through real MCP' },
      sources: [{ reference: 'src/acknowledged-fixture.ts', kind: 'file', note: 'acknowledged caller attribution' }],
    } });
    assert.equal(acknowledged.isError, undefined, 'the first MCP client receives the acknowledged checkpoint result');
    const acknowledgedSaved = (acknowledged.structuredContent as { result: { id: string; status: string; verification: string; sources: Array<{ reference: string; verification: string }> } }).result;
    assert.equal(acknowledgedSaved.status, 'saved');
    assert.equal(acknowledgedSaved.verification, 'unverified');
    assert.deepEqual(acknowledgedSaved.sources.map((source) => [source.reference, source.verification]), [['src/acknowledged-fixture.ts', 'unverified']]);

    const pendingSave = first.client.callTool({ name: 'checkpoint_save', arguments: {
      projectId: 'restart-project', taskId: 'restart-task', dedupeKey: 'restart-key', summary: 'committed through MCP before SIGKILL',
      details: 'durable checkpoint data', sessionAgent: 'fixture', sessionId: 'restart-session', workspace: '/synthetic',
      coverage: { status: 'complete', notes: 'saved by real MCP call' },
      sources: [{ reference: 'src/recovery-fixture.ts', kind: 'file', note: 'caller-provided attribution' }],
    } });
    const markerDeadline = Date.now() + 5_000;
    while (!existsSync(committedFile) && Date.now() < markerDeadline) await delay(10);
    assert.equal(existsSync(committedFile), true, 'test core reached the post-commit, pre-response crash window');
    const committed = JSON.parse(await readFile(committedFile, 'utf8')) as { id: string; status: string; verification: string; sources: Array<{ reference: string; verification: string }> };
    assert.equal(committed.status, 'saved');
    assert.equal(committed.verification, 'unverified');
    assert.deepEqual(committed.sources.map((source) => [source.reference, source.verification]), [['src/recovery-fixture.ts', 'unverified']]);
    process.kill(firstIdentity.pid, 'SIGKILL');
    const pendingOutcome = await pendingSave;
    assert.equal(pendingOutcome.isError, true, 'the MCP caller receives an error, not a false saved receipt after the owning core dies');
    try { process.kill(firstIdentity.pid, 0); assert.fail('SIGKILLed core is still alive'); } catch (error) { if (error instanceof Error && error.message === 'SIGKILLed core is still alive') throw error; }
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
    const checkpointsA = (loadedAContent?.result as { checkpoints: Array<{ id: string; dedupeKey: string; summary: string; verification: string; sessionId: string | null; sources: Array<{ reference: string; verification: string }> }> }).checkpoints;
    const checkpointsB = (loadedBContent?.result as { checkpoints: Array<{ id: string; dedupeKey: string; summary: string }> }).checkpoints;
    const recoveredAcknowledged = checkpointsA.find((checkpoint) => checkpoint.dedupeKey === 'acknowledged-before-kill');
    const recoveredUncertain = checkpointsA.find((checkpoint) => checkpoint.dedupeKey === 'restart-key');
    assert.equal(recoveredAcknowledged?.id, acknowledgedSaved.id);
    assert.equal(recoveredAcknowledged?.summary, 'acknowledged checkpoint before SIGKILL');
    assert.equal(recoveredAcknowledged?.verification, 'unverified');
    assert.equal(recoveredAcknowledged?.sessionId, 'acknowledged-session');
    assert.deepEqual(recoveredAcknowledged?.sources.map((source) => [source.reference, source.verification]), [['src/acknowledged-fixture.ts', 'unverified']]);
    assert.equal(recoveredUncertain?.id, committed.id);
    assert.equal(recoveredUncertain?.summary, 'committed through MCP before SIGKILL');
    assert.ok(checkpointsB.some((checkpoint) => checkpoint.id === acknowledgedSaved.id && checkpoint.dedupeKey === 'acknowledged-before-kill'));
    assert.ok(checkpointsB.some((checkpoint) => checkpoint.id === committed.id && checkpoint.dedupeKey === 'restart-key'));
    const acknowledgedRetry = await replacementA.client.callTool({ name: 'checkpoint_save', arguments: {
      projectId: 'restart-project', taskId: 'restart-task', dedupeKey: 'acknowledged-before-kill', summary: 'changed acknowledged retry', details: 'must retain acknowledged commit',
      sessionAgent: 'different retry agent', workspace: '/different', coverage: { status: 'partial' }, sources: [],
    } });
    const retriedAcknowledged = (acknowledgedRetry.structuredContent as { result: { id: string; summary: string; sessionId: string; sources: Array<{ reference: string; verification: string }> } }).result;
    assert.equal(retriedAcknowledged.id, acknowledgedSaved.id);
    assert.equal(retriedAcknowledged.summary, 'acknowledged checkpoint before SIGKILL');
    assert.equal(retriedAcknowledged.sessionId, 'acknowledged-session');
    assert.deepEqual(retriedAcknowledged.sources.map((source) => [source.reference, source.verification]), [['src/acknowledged-fixture.ts', 'unverified']]);
    const retry = await replacementA.client.callTool({ name: 'checkpoint_save', arguments: {
      projectId: 'restart-project', taskId: 'restart-task', dedupeKey: 'restart-key', summary: 'changed retry payload', details: 'must retain original commit',
      sessionAgent: 'different retry agent', workspace: '/different', coverage: { status: 'partial' }, sources: [],
    } });
    const retried = (retry.structuredContent as { result: { id: string; summary: string; sessionId: string; sources: Array<{ reference: string; verification: string }> } }).result;
    assert.equal(retried.id, committed.id);
    assert.equal(retried.summary, 'committed through MCP before SIGKILL');
    assert.equal(retried.sessionId, 'restart-session');
    assert.equal(retried.sources[0]?.reference, 'src/recovery-fixture.ts');
    await replacementA.client.close();
    const survivingClientLoad = await replacementB.client.callTool({ name: 'task_load', arguments: { projectId: 'restart-project', taskId: 'restart-task' } });
    const survivingPacket = survivingClientLoad.structuredContent as StructuredTaskLoad;
    assert.equal(survivingPacket.result.checkpoints[0]?.id, committed.id);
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
  const endpointDir = join('/tmp', `memories-${process.getuid?.() ?? 'user'}`);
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
  const endpointDir = join('/tmp', `memories-${process.getuid?.() ?? 'user'}`);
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

test('MCP stdio rejects an oversized wire frame at the configured transport limit', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new StdioServerTransport(input, output, { maxBufferSize: MAX_MCP_FRAME_BYTES });
  let receivedError: Error | undefined;
  transport.onerror = (error) => { receivedError = error; };
  await transport.start();
  input.write(Buffer.from(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"padding":"${'x'.repeat(MAX_MCP_FRAME_BYTES + 1)}"}}\n`));
  assert.match(receivedError?.message ?? '', new RegExp(`ReadBuffer exceeded maximum size of ${MAX_MCP_FRAME_BYTES} bytes`));
  await transport.close();
});

test('shared-core client bounds pending requests and rejects oversized outbound frames before send', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const root = await mkdtemp(join(tmpdir(), 'memories-client-bound-'));
  const canonical = realpathSync(root);
  const endpointDir = join('/tmp', `memories-${process.getuid?.() ?? 'user'}`);
  try { mkdirSync(endpointDir, { mode: 0o700 }); } catch { /* Existing private endpoint directory. */ }
  const endpoint = join(endpointDir, `${createHash('sha256').update(canonical).digest('hex').slice(0, 32)}.sock`);
  const owner = createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line) continue;
        const request = JSON.parse(line) as { id: string; request: { op: string } };
        if (request.request.op === 'identity') socket.write(`${JSON.stringify({ id: request.id, ok: true, result: { protocolVersion: 1, coreId: randomUUID(), pid: process.pid, dataRoot: canonical } })}\n`);
      }
    });
  });
  const client = new SharedCoreClient(root);
  let byteClient: SharedCoreClient | undefined;
  try {
    await new Promise<void>((resolvePromise, reject) => { owner.once('error', reject); owner.listen(endpoint, resolvePromise); });
    await client.connect();
    const pending = Array.from({ length: 16 }, () => client.call('task-load', { projectId: 'p', taskId: 't' }));
    await assert.rejects(client.call('task-load', { projectId: 'p', taskId: 't' }), (error: Error & { code?: string }) => error.code === 'resource_limit');
    client.close();
    const settled = await Promise.allSettled(pending);
    assert.equal(settled.every((result) => result.status === 'rejected'), true);

    const createdByteClient = new SharedCoreClient(root);
    byteClient = createdByteClient;
    await createdByteClient.connect();
    const largeRequest = { projectId: 'p', taskId: 't', padding: 'x'.repeat(120_000) };
    const bytePending = Array.from({ length: 8 }, () => createdByteClient.call('task-load', largeRequest));
    await assert.rejects(createdByteClient.call('task-load', largeRequest), (error: Error & { code?: string }) => error.code === 'resource_limit');
    createdByteClient.close();
    assert.equal((await Promise.allSettled(bytePending)).every((result) => result.status === 'rejected'), true);
  } finally {
    byteClient?.close();
    client.close();
    await new Promise<void>((resolvePromise) => owner.close(() => resolvePromise()));
    try { unlinkSync(endpoint); } catch { /* owner close removed it */ }
    await rm(root, { recursive: true, force: true });
  }
});

test('peer resets and nonreading IPC clients are isolated from the healthy MCP connection', async (t) => {
  if (process.platform !== 'linux') { t.skip('Stage 2 runtime is tested on Linux only'); return; }
  const root = await mkdtemp(join(tmpdir(), 'memories-peer-failure-'));
  const setup = new MemoriesStore(root);
  setup.registerProject({ id: 'peer-project', name: 'Peer failure fixture' });
  setup.createTask({ id: 'peer-task', projectId: 'peer-project', objective: 'Bound socket output' });
  for (let i = 0; i < 20; i++) setup.saveCheckpoint({
    projectId: 'peer-project', taskId: 'peer-task', dedupeKey: `large-${i}`, summary: `payload-${i}`, details: 'x'.repeat(20_000),
    sessionAgent: 'fixture', workspace: '/synthetic', coverage: { status: 'partial' }, sources: Array.from({ length: 50 }, () => ({ reference: 's'.repeat(2_000), kind: 'other' as const, note: 'n'.repeat(1_000) })),
  });
  setup.close();
  const marker = join(root, 'request-started');
  const outboundTrace = join(root, 'outbound-trace.json');
  const peerStats = join(root, 'peer-stats.json');
  const healthy = startMcpClient(root, { MEMORIES_TEST_RESPONSE_DELAY_MS: '500', MEMORIES_TEST_REQUEST_STARTED_FILE: marker, MEMORIES_TEST_OUTBOUND_TRACE_FILE: outboundTrace, MEMORIES_TEST_PEER_STATS_FILE: peerStats });
  try {
    await healthy.client.connect(healthy.transport);
    const identityBeforeResource = await healthy.client.readResource({ uri: 'memories://runtime/identity' });
    const identityBefore = JSON.parse(identityBeforeResource.contents[0] && 'text' in identityBeforeResource.contents[0] ? identityBeforeResource.contents[0].text : '{}') as { pid: number; coreId: string };
    const referencePacket = await healthy.client.callTool({ name: 'task_load', arguments: { projectId: 'peer-project', taskId: 'peer-task' } });
    assert.ok(Buffer.byteLength(JSON.stringify(referencePacket.structuredContent)) > 3_000_000, 'nonreading fixture produces multi-megabyte core responses');
    const endpoint = join('/tmp', `memories-${process.getuid?.() ?? 'user'}`, `${createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)}.sock`);
    for (let i = 0; i < 3; i++) {
      try { unlinkSync(marker); } catch { /* marker is absent before this request */ }
      const reset = createConnection(endpoint);
      reset.on('error', () => {});
      await new Promise<void>((resolvePromise, reject) => { reset.once('connect', resolvePromise); reset.once('error', reject); });
      reset.write(`${JSON.stringify({ id: randomUUID(), request: { op: 'task-load', input: { projectId: 'peer-project', taskId: 'peer-task' } } })}\n`);
      const requestDeadline = Date.now() + 2_000;
      while (!existsSync(marker) && Date.now() < requestDeadline) await delay(10);
      assert.equal(existsSync(marker), true, 'core accepted the request before the peer reset');
      reset.destroy();
      const cleanupDeadline = Date.now() + 2_000;
      let stats = { clients: -1, pending: -1, outboundPeers: -1, activeRequests: -1, inflight: -1 };
      while (Date.now() < cleanupDeadline) {
        stats = JSON.parse(await readFile(peerStats, 'utf8')) as typeof stats;
        if (stats.clients === 1 && stats.pending === 0 && stats.outboundPeers === 0 && stats.activeRequests === 0 && stats.inflight === 0) break;
        await delay(20);
      }
      assert.deepEqual(stats, { clients: 1, pending: 0, outboundPeers: 0, activeRequests: 0, inflight: 0 }, 'finished work on disconnected peers leaves no retained socket state');
    }

    const slow = createConnection(endpoint);
    slow.on('error', () => {});
    await new Promise<void>((resolvePromise, reject) => { slow.once('connect', resolvePromise); slow.once('error', reject); });
    try { unlinkSync(marker); } catch { /* Request marker was already cleared before the prior peer. */ }
    const requests = Array.from({ length: 8 }, () => `${JSON.stringify({ id: randomUUID(), request: { op: 'task-load', input: { projectId: 'peer-project', taskId: 'peer-task' } } })}\n`).join('');
    slow.write(requests);
    const slowDeadline = Date.now() + 2_000;
    while (!existsSync(marker) && Date.now() < slowDeadline) await delay(10);
    assert.equal(existsSync(marker), true, 'core accepted work from the nonreading peer');
    const outboundDeadline = Date.now() + 4_000;
    let trace = '';
    while (Date.now() < outboundDeadline) {
      trace = existsSync(outboundTrace) ? await readFile(outboundTrace, 'utf8') : '';
      if (trace.split('\n').some((line) => line.includes('"rejected":true'))) break;
      await delay(20);
    }
    assert.ok(trace.split('\n').some((line) => line.includes('"rejected":true')), 'core rejects queued responses when an unacknowledging peer exceeds the byte budget');
    slow.destroy();
    const healthyLoad = await healthy.client.callTool({ name: 'task_load', arguments: { projectId: 'peer-project', taskId: 'peer-task' } });
    assert.equal(healthyLoad.isError, undefined, 'a real MCP tool call succeeds after peer failures');
    const healthyPacket = healthyLoad.structuredContent as StructuredTaskLoad;
    assert.equal(healthyPacket.result.checkpoints.length, 20);
    const identityAfterResource = await healthy.client.readResource({ uri: 'memories://runtime/identity' });
    const identityAfter = JSON.parse(identityAfterResource.contents[0] && 'text' in identityAfterResource.contents[0] ? identityAfterResource.contents[0].text : '{}') as { pid: number; coreId: string };
    assert.deepEqual(identityAfter, identityBefore, 'one peer failure does not terminate or replace the shared core');
  } finally {
    await healthy.client.close();
    await delay(1_050);
    await rm(root, { recursive: true, force: true });
  }
});
