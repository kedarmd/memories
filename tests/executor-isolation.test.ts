import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CODEX_PERMISSION_PROFILE, codexPermissionOverrides } from '../src/executor.ts';

test('Codex permission profile exposes only the synthetic read-only snapshot and blocks recursive IPC', { skip: process.platform !== 'linux' }, async (t) => {
  const codex = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 5_000 });
  if (codex.status !== 0) { t.skip('Codex CLI is unavailable for the enforced sandbox boundary test'); return; }
  const root = mkdtempSync(join(tmpdir(), 'memories-sandbox-fixture-'));
  const workspace = join(root, 'snapshot');
  const original = join(root, 'original');
  const secretSibling = join(root, 'not-approved.txt');
  const recursiveSocket = join(original, 'memories.sock');
  const sentinel = join(workspace, 'write-sentinel.txt');
  mkdirSync(workspace, { mode: 0o700 });
  mkdirSync(original, { mode: 0o700 });
  writeFileSync(join(workspace, 'allowed.txt'), 'synthetic snapshot\n', { mode: 0o400 });
  writeFileSync(join(original, 'source.txt'), 'synthetic original\n', { mode: 0o600 });
  writeFileSync(secretSibling, 'unapproved sibling\n', { mode: 0o600 });
  const server = createServer((socket) => socket.end('recursive access succeeded'));
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(recursiveSocket, resolve); });
  const run = (command: string[]) => spawnSync('codex', ['sandbox', '--permission-profile', CODEX_PERMISSION_PROFILE,
    '--cd', workspace, ...codexPermissionOverrides(workspace), '--', ...command], { cwd: workspace, encoding: 'utf8', timeout: 10_000 });
  try {
    const allowed = run(['/bin/cat', join(workspace, 'allowed.txt')]);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(allowed.stdout, 'synthetic snapshot\n');
    const deniedSibling = run(['/bin/cat', secretSibling]);
    assert.notEqual(deniedSibling.status, 0, 'unapproved sibling path must be hidden by sandbox');
    const deniedOriginal = run(['/bin/cat', join(original, 'source.txt')]);
    assert.notEqual(deniedOriginal.status, 0, 'original project tree must not be mounted into tool sandbox');
    const deniedRecursiveIpc = run(['/usr/sbin/python3', '-c', `import socket,sys\ns=socket.socket(socket.AF_UNIX)\ntry: s.connect(${JSON.stringify(recursiveSocket)})\nexcept OSError: print('denied'); sys.exit(17)\nsys.exit(0)`]);
    assert.notEqual(deniedRecursiveIpc.status, 0, 'sandbox tools must not connect back to a Memories-like IPC socket outside the snapshot');
    assert.match(deniedRecursiveIpc.stdout, /denied/);
    const deniedWrite = run(['/bin/sh', '-c', `printf forbidden > ${sentinel}`]);
    assert.notEqual(deniedWrite.status, 0, 'snapshot must be read-only inside enforced sandbox');
    assert.equal(existsSync(sentinel), false);
    assert.equal(readFileSync(join(original, 'source.txt'), 'utf8'), 'synthetic original\n');
    assert.match(codexPermissionOverrides(workspace).join(' '), /network\.enabled=false/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
