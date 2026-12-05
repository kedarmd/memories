import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeGit, pinPrimary } from '../src/knowledge-git.ts';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'memories-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'config', 'user.name', 'Fixture');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'invoice.ts'), 'export function calculateInvoice() {}\n');
  writeFileSync(join(root, 'src', 'old.ts'), 'export const oldRate = 1;\n');
  writeFileSync(join(root, 'README.md'), '# Billing architecture\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  return root;
}

test('refresh uses immutable primary evidence from a linked worktree and leaves repository files alone', async (t) => {
  const root = fixture(t);
  const target = mkdtempSync(join(tmpdir(), 'memories-linked-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  git(root, 'worktree', 'add', '-b', 'feature', target);
  writeFileSync(join(target, 'src', 'invoice.ts'), 'export function dirtyImplementation() {}\n');
  git(target, 'tag', 'main');
  git(target, 'add', '.');
  git(target, 'commit', '-m', 'feature');
  writeFileSync(join(target, 'README.md'), '# Uncommitted heading\n');
  const changedFile = join(target, 'README.md');
  const adminDir = git(target, 'rev-parse', '--absolute-git-dir');
  const indexBytes = readFileSync(join(adminDir, 'index'));
  const configBytes = readFileSync(join(root, '.git', 'config'));
  const statusBefore = git(target, 'status', '--porcelain=v1');
  const commit = await pinPrimary(target, 'main');
  assert.equal(commit, git(root, 'rev-parse', 'refs/heads/main'));
  const snapshot = await analyzeGit(target, commit, null);
  assert.equal(snapshot.coverage, 'complete');
  const text = JSON.stringify(snapshot);
  assert.match(text, /calculateInvoice/u);
  assert.doesNotMatch(text, /dirtyImplementation|Uncommitted heading/u);
  for (const section of snapshot.sections) {
    assert.equal(section.citation.commit, commit);
    assert.equal(section.citation.blob, git(root, 'rev-parse', `${commit}:${section.citation.path}`));
  }
  assert.deepEqual(indexBytes, readFileSync(join(adminDir, 'index')));
  assert.deepEqual(configBytes, readFileSync(join(root, '.git', 'config')));
  assert.equal(readFileSync(changedFile, 'utf8'), '# Uncommitted heading\n');
  assert.equal(git(target, 'status', '--porcelain=v1'), statusBefore);
  assert.equal(git(target, 'branch', '--show-current'), 'feature');
});

test('incremental analysis replaces changed source, drops removed paths, and repins retained citations', async (t) => {
  const root = fixture(t);
  const first = await analyzeGit(root, await pinPrimary(root, 'refs/heads/main'), null);
  git(root, 'branch', 'before');
  renameSync(join(root, 'src', 'old.ts'), join(root, 'src', 'rates.ts'));
  writeFileSync(join(root, 'src', 'invoice.ts'), 'export function estimateInvoice() {}\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'change billing');
  const second = await analyzeGit(root, await pinPrimary(root, 'main'), first);
  assert.equal(second.mode, 'incremental');
  assert.equal(second.base, first.commit);
  assert.equal(second.coverage, 'complete');
  assert.deepEqual(second.sections.map((section) => section.citation.path), ['README.md', 'src/invoice.ts', 'src/rates.ts']);
  assert.equal(second.sections[0]?.id, first.sections[0]?.id);
  assert.equal(second.sections[0]?.citation.commit, second.commit);
  assert.match(second.sections[1]!.markdown, /estimateInvoice/u);
  assert.doesNotMatch(second.sections[1]!.markdown, /calculateInvoice/u);
  assert.equal((await analyzeGit(root, second.commit, second)).mode, 'unchanged');

  git(root, 'switch', 'before');
  writeFileSync(join(root, 'README.md'), '# Alternative history\n');
  git(root, 'add', 'README.md');
  git(root, 'commit', '-m', 'divergence');
  const divergent = await analyzeGit(root, await pinPrimary(root, 'before'), second);
  assert.equal(divergent.mode, 'fallback');
  assert.match(divergent.sections[0]!.markdown, /Alternative history/u);
});

test('unknown refs, non-root paths and oversized or symlinked source are handled conservatively', async (t) => {
  const root = fixture(t);
  git(root, 'tag', 'only-tag');
  await assert.rejects(pinPrimary(root, 'only-tag'), /branch is unavailable/u);
  await assert.rejects(pinPrimary(root, 'refs/tags/only-tag'), /explicit local branch/u);
  await assert.rejects(pinPrimary(join(root, 'src'), 'main'), /not the Git worktree root/u);
  await assert.rejects(analyzeGit(root, 'HEAD', null), /local Git commit/u);
  symlinkSync('/dev/zero', join(root, 'src', 'linked.ts'));
  writeFileSync(join(root, 'src', 'huge.ts'), 'x'.repeat(96_001));
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'out of coverage');
  const snapshot = await analyzeGit(root, await pinPrimary(root, 'main'), null);
  assert.equal(snapshot.coverage, 'partial');
  assert.equal(snapshot.sections.some(({ citation }) => citation.path === 'src/linked.ts'), false);
  assert.match(snapshot.notes.join(' '), /source observations were omitted/u);
});

test('missing local objects fail with no fallback to working files', async (t) => {
  const root = fixture(t);
  const commit = await pinPrimary(root, 'main');
  const accepted = await analyzeGit(root, commit, null);
  const blob = git(root, 'rev-parse', `${commit}:README.md`);
  const path = join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
  rmSync(path);
  await assert.rejects(analyzeGit(root, commit, null), /source blob is unavailable locally/u);
  await assert.rejects(analyzeGit(root, commit, accepted), /source blob is unavailable locally/u);
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), '# Billing architecture\n');
});
