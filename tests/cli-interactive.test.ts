import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const node = process.execPath;

function shellQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

async function interactive(cwd: string, dataRoot: string, answers: string[]): Promise<{ code: number; output: string }> {
  const command = `cd ${shellQuote(cwd)} && ${shellQuote(node)} --experimental-strip-types ${shellQuote(cli)} register-project --data-dir ${shellQuote(dataRoot)}`;
  const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let prompt = 0;
  const advance = (chunk: Buffer) => {
    output += chunk.toString('utf8');
    const prompts = ['Project ID [', 'Display name [', 'Register project "'];
    while (prompt < prompts.length && output.includes(prompts[prompt]!)) {
      const answer = answers[prompt] ?? '';
      if (answer === 'EOF') child.stdin.end();
      else if (answer === 'SIGINT') child.stdin.write(Buffer.from([3]));
      else child.stdin.write(`${answer}\n`);
      prompt += 1;
    }
  };
  child.stdout.on('data', advance);
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`PTY interaction timed out: ${output}`)); }, 20_000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, output }); });
  });
}

test('interactive registration prompts in a PTY, resolves nested Git roots, and only persists after confirmation', async (t) => {
  if (process.platform !== 'linux' || spawnSync('script', ['--version'], { encoding: 'utf8' }).status !== 0) { t.skip('util-linux script PTY is unavailable'); return; }
  const temp = mkdtempSync(join(tmpdir(), 'memories-cli-pty-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repository = join(temp, 'repository');
  const nested = join(repository, 'nested', 'module');
  mkdirSync(nested, { recursive: true });
  execFileSync('git', ['init', '-q', repository]);
  const dataRoot = join(temp, 'data');

  const accepted = await interactive(nested, dataRoot, ['custom-id', 'Custom display', 'yes']);
  assert.equal(accepted.code, 0, accepted.output);
  assert.match(accepted.output, new RegExp(`Canonical Git repository root: ${repository.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`));
  const db = new Database(join(dataRoot, 'memories.sqlite'));
  assert.deepEqual(db.prepare('SELECT id,name,git_root FROM projects').all(), [{ id: 'custom-id', name: 'Custom display', git_root: repository }]);
  db.close();
  const runCli = (args: string[], input?: string) => spawnSync(node, ['--experimental-strip-types', cli, ...args, '--data-dir', dataRoot], { encoding: 'utf8', input, timeout: 15_000 });
  const listed = runCli(['projects']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /custom-id/u);
  const updated = runCli(['project-update'], JSON.stringify({ projectId: 'custom-id', name: 'Updated display' }));
  assert.equal(updated.status, 0, updated.stderr);
  const archived = runCli(['project-archive', '--confirm'], JSON.stringify({ projectId: 'custom-id' }));
  assert.equal(archived.status, 0, archived.stderr);
  const archivedList = runCli(['projects', '--archived']);
  assert.equal(archivedList.status, 0, archivedList.stderr);
  assert.match(archivedList.stdout, /Updated display/u);
  const restorePreview = runCli(['project-restore-preview'], JSON.stringify({ projectId: 'custom-id' }));
  assert.equal(restorePreview.status, 0, restorePreview.stderr);
  assert.match(restorePreview.stdout, /"identityStatus": "verified"/u);
  const restored = runCli(['project-restore'], JSON.stringify({ projectId: 'custom-id' }));
  assert.equal(restored.status, 0, restored.stderr);

  const cancelledRoot = join(temp, 'cancelled-data');
  const cancelled = await interactive(repository, cancelledRoot, ['', '', 'no']);
  assert.equal(cancelled.code, 0, cancelled.output);
  assert.match(cancelled.output, /cancelled/iu);
  const cancelledDb = new Database(join(cancelledRoot, 'memories.sqlite'));
  assert.equal((cancelledDb.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n, 0);
  cancelledDb.close();
});

test('interactive registration rejects non-Git directories before asking for values', async (t) => {
  if (process.platform !== 'linux' || spawnSync('script', ['--version'], { encoding: 'utf8' }).status !== 0) { t.skip('util-linux script PTY is unavailable'); return; }
  const temp = mkdtempSync(join(tmpdir(), 'memories-cli-pty-nongit-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const result = await interactive(temp, join(temp, 'data'), []);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /not inside a Git repository/u);
});

test('EOF and Ctrl+C before interactive confirmation leave registrations unchanged', async (t) => {
  if (process.platform !== 'linux' || spawnSync('script', ['--version'], { encoding: 'utf8' }).status !== 0) { t.skip('util-linux script PTY is unavailable'); return; }
  const temp = mkdtempSync(join(tmpdir(), 'memories-cli-pty-cancel-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repository = join(temp, 'repository');
  mkdirSync(repository);
  execFileSync('git', ['init', '-q', repository]);
  for (const [name, answer] of [['eof', 'EOF'], ['interrupt', 'SIGINT']] as const) {
    const dataRoot = join(temp, name);
    await interactive(repository, dataRoot, [answer]);
    const db = new Database(join(dataRoot, 'memories.sqlite'));
    assert.equal((db.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n, 0, `${name} must not persist registration`);
    db.close();
  }
});
