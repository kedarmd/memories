import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { MemoriesStore } from '../src/storage.ts';

function git(cwd: string, ...args: string[]) { execFileSync('git', args, { cwd, stdio: 'ignore' }); }

test('browser project preview resolves nested paths without guessing a primary branch; registration and edits preserve identity', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'memories-project-management-'));
  const data = join(temp, 'data');
  const repository = join(temp, 'repository');
  mkdirSync(repository);
  mkdirSync(join(repository, 'nested', 'module'), { recursive: true });
  git(repository, 'init', '-q');
  git(repository, 'config', 'user.name', 'Memories test');
  git(repository, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repository, 'README.md'), 'fixture');
  git(repository, 'add', 'README.md');
  git(repository, 'commit', '-qm', 'fixture');
  git(repository, 'branch', '-M', 'main');
  const otherRepository = join(temp, 'other-repository');
  mkdirSync(otherRepository);
  git(otherRepository, 'init', '-q');
  const linkedWorktree = join(temp, 'linked-worktree');
  git(repository, 'worktree', 'add', '-q', '-b', 'feature', linkedWorktree);
  const store = new MemoriesStore(data);
  try {
    const preview = store.previewBrowserProject({ path: join(repository, 'nested', 'module') });
    assert.equal(preview.gitRoot, repository);
    assert.equal(preview.suggestedId, 'repository');
    assert.equal(preview.suggestedBranch, null, 'without origin/HEAD the browser does not guess a primary branch');
    assert.equal(preview.conflictProjectId, null);

    await assert.rejects(store.registerBrowserProject({ path: otherRepository, id: 'wrong-confirmation', name: 'Wrong', branch: null, initialRefresh: false, expectedGitRoot: repository, expectedIdentity: preview.identity }, () => false), /changed after preview/);
    const registered = await store.registerBrowserProject({ path: join(repository, 'nested'), id: 'repo-memory', name: 'Repository Memory', branch: null, initialRefresh: false, expectedGitRoot: preview.gitRoot, expectedIdentity: preview.identity }, () => false);
    assert.equal(registered.project.id, 'repo-memory');
    assert.equal(store.registerProject({ id: 'repo-memory', name: 'Repository Memory', gitRoot: linkedWorktree }).id, 'repo-memory',
      'a linked worktree reuses the project when the caller supplies its stable ID');
    assert.throws(() => store.registerProject({ id: 'duplicate-worktree', name: 'Duplicate', gitRoot: linkedWorktree }), /already associated with project ID repo-memory/u);
    const duplicate = store.previewBrowserProject({ path: repository });
    assert.equal(duplicate.conflictProjectId, 'repo-memory');
    assert.equal(store.previewBrowserProject({ path: linkedWorktree }).conflictProjectId, 'repo-memory',
      'a linked worktree shares the canonical Git common directory with the registered repository');

    assert.throws(() => store.updateProject({ projectId: 'repo-memory', name: 'New Name', path: temp }), /not inside a Git repository/);
    assert.throws(() => store.previewProjectUpdate({ projectId: 'repo-memory', path: otherRepository }), /same verifiable Git identity/);
    store.createTask({ projectId: 'repo-memory', id: 'history-task', objective: 'Keep the project history' });
    store.associateSession({ projectId: 'repo-memory', taskId: 'history-task', sessionId: 'root-change-session', sessionAgent: 'codex', workspace: repository });
    store.knowledge.configure({ projectId: 'repo-memory', branch: 'main' });
    const db = new Database(store.databasePath);
    db.prepare('INSERT INTO refresh_provider_settings(project_id,model,categories,version,selection_version) VALUES(?,?,?,?,?)')
      .run('repo-memory', 'fixture-model', '{}', 'fixture-consent', 'fixture-selection');
    db.close();
    const stalePlan = store.previewProjectUpdate({ projectId: 'repo-memory', path: linkedWorktree });
    store.updateProject({ projectId: 'repo-memory', name: 'Concurrent rename' });
    assert.throws(() => store.updateProject({ projectId: 'repo-memory', path: linkedWorktree, expectedRevision: stalePlan.expectedRevision, expectedIdentity: stalePlan.identity ?? undefined }), /changed after preview/);
    const plan = store.previewProjectUpdate({ projectId: 'repo-memory', path: linkedWorktree });
    assert.equal(plan.rootChanged, true);
    assert.equal(plan.sessionAssociations, 1);
    assert.equal(plan.providerSourceConsentWillBeRevoked, true);
    const rootChange = store.updateProject({ projectId: 'repo-memory', path: linkedWorktree, expectedRevision: plan.expectedRevision, expectedIdentity: plan.identity ?? undefined });
    assert.equal(rootChange.invalidatedSessionAssociations, true);
    assert.equal(store.getProject({ projectId: 'repo-memory' })?.gitRoot, linkedWorktree);
    const reopened = new Database(store.databasePath);
    assert.equal((reopened.prepare('SELECT count(*) AS n FROM session_associations WHERE project_id=?').get('repo-memory') as { n: number }).n, 0);
    assert.equal((reopened.prepare('SELECT count(*) AS n FROM refresh_provider_settings WHERE project_id=?').get('repo-memory') as { n: number }).n, 0);
    reopened.close();
    const updated = store.updateProject({ projectId: 'repo-memory', name: 'New Name' });
    assert.equal(updated.name, 'New Name');
    assert.equal(updated.gitRoot, linkedWorktree);
  } finally { store.close(); rmSync(temp, { recursive: true, force: true }); }
});

test('legacy path aliases are canonicalized for conflict checks and restore rejects a replaced repository', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'memories-project-identity-'));
  const data = join(temp, 'data');
  const repository = join(temp, 'repository');
  const nested = join(repository, 'nested');
  mkdirSync(nested, { recursive: true });
  git(repository, 'init', '-q');
  git(repository, 'config', 'user.name', 'Memories test');
  git(repository, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repository, 'README.md'), 'fixture');
  git(repository, 'add', 'README.md');
  git(repository, 'commit', '-qm', 'fixture');
  const linkedWorktree = join(temp, 'legacy-linked-worktree');
  git(repository, 'worktree', 'add', '-q', '-b', 'legacy-feature', linkedWorktree);
  const otherRepository = join(temp, 'other-repository');
  mkdirSync(otherRepository);
  git(otherRepository, 'init', '-q');
  const store = new MemoriesStore(data);
  try {
    const selectedPath = join(temp, 'selected-repository');
    symlinkSync(repository, selectedPath);
    const pathPreview = store.previewBrowserProject({ path: selectedPath });
    unlinkSync(selectedPath);
    symlinkSync(otherRepository, selectedPath);
    await assert.rejects(store.registerBrowserProject({ path: selectedPath, id: 'retargeted', name: 'Retargeted', branch: null, initialRefresh: false, expectedGitRoot: pathPreview.gitRoot, expectedIdentity: pathPreview.identity }, () => false), /changed after preview/);
    store.registerProject({ id: 'legacy-alias', name: 'Legacy alias', gitRoot: nested });
    assert.equal(store.previewBrowserProject({ path: repository }).conflictProjectId, 'legacy-alias');
    store.archiveProject({ projectId: 'legacy-alias' });
    const verified = store.previewProjectRestore({ projectId: 'legacy-alias' });
    assert.equal(verified.identityStatus, 'verified');
    const aliasDb = new Database(store.databasePath);
    aliasDb.prepare('INSERT INTO projects(id,name,git_root,created_at) VALUES(?,?,?,?)').run('active-alias', 'Active alias', nested, new Date().toISOString());
    assert.throws(() => store.restoreProject({ projectId: 'legacy-alias', expectedIdentity: verified.identity }), /already used by active project active-alias/);
    aliasDb.prepare('DELETE FROM projects WHERE id=?').run('active-alias');
    aliasDb.prepare('INSERT INTO projects(id,name,git_root,created_at) VALUES(?,?,?,?)').run('active-alias', 'Legacy linked worktree', linkedWorktree, new Date().toISOString());
    assert.throws(() => store.restoreProject({ projectId: 'legacy-alias', expectedIdentity: verified.identity }), /root or Git identity is already used by active project active-alias/,
      'legacy registrations with distinct linked-worktree roots still conflict by shared Git identity');
    aliasDb.prepare('DELETE FROM projects WHERE id=?').run('active-alias');
    aliasDb.close();
    const moved = join(temp, 'original-moved');
    renameSync(repository, moved);
    mkdirSync(repository);
    git(repository, 'init', '-q');
    assert.throws(() => store.previewProjectRestore({ projectId: 'legacy-alias' }), /identity changed/);
    assert.throws(() => store.restoreProject({ projectId: 'legacy-alias', expectedIdentity: verified.identity }), /repository changed after restore preview/);
    rmSync(repository, { recursive: true, force: true });
    renameSync(moved, repository);
    const restoredPreview = store.previewProjectRestore({ projectId: 'legacy-alias' });
    assert.equal(restoredPreview.identity, verified.identity);
    assert.equal(store.restoreProject({ projectId: 'legacy-alias' }).archived, false, 'a stored identity is checked directly so CLI restore remains usable without a preview token');
  } finally { store.close(); rmSync(temp, { recursive: true, force: true }); }
});

test('settings refuse to bless a replaced known repository and preserve state on rejection', () => {
  const temp = mkdtempSync(join(tmpdir(), 'memories-project-replaced-settings-'));
  const data = join(temp, 'data');
  const repository = join(temp, 'repository');
  const replacement = join(temp, 'replacement');
  mkdirSync(repository);
  git(repository, 'init', '-q');
  git(repository, 'config', 'user.name', 'Memories test');
  git(repository, 'config', 'user.email', 'test@example.invalid');
  git(repository, 'branch', '-M', 'main');
  writeFileSync(join(repository, 'README.md'), 'original');
  git(repository, 'add', 'README.md');
  git(repository, 'commit', '-qm', 'original');
  const store = new MemoriesStore(data);
  try {
    const preview = store.previewBrowserProject({ path: repository });
    store.registerBrowserProject({ path: repository, id: 'verified-settings', name: 'Original', branch: null, initialRefresh: false, expectedGitRoot: preview.gitRoot, expectedIdentity: preview.identity }, () => false);
    store.createTask({ projectId: 'verified-settings', id: 'settings-task', objective: 'Preserve on identity mismatch' });
    store.associateSession({ projectId: 'verified-settings', taskId: 'settings-task', sessionId: 'settings-session', sessionAgent: 'codex', workspace: repository });
    store.saveCheckpoint({ projectId: 'verified-settings', taskId: 'settings-task', dedupeKey: 'preserve-checkpoint', summary: 'Retain history', details: 'A rejected settings mutation must not change history.', sessionAgent: 'codex', sessionId: 'settings-session', workspace: repository, coverage: { status: 'partial', notes: '' }, sources: [] });
    store.knowledge.configure({ projectId: 'verified-settings', branch: 'main' });
    const db = new Database(store.databasePath);
    db.prepare('INSERT INTO refresh_provider_settings(project_id,model,categories,version,selection_version) VALUES(?,?,?,?,?)')
      .run('verified-settings', 'fixture-model', '{}', 'fixture-consent', 'fixture-selection');
    db.close();
    renameSync(repository, replacement);
    mkdirSync(repository);
    git(repository, 'init', '-q');
    assert.throws(() => store.previewProjectUpdate({ projectId: 'verified-settings' }), /identity at the registered path changed/u);
    assert.throws(() => store.updateProject({ projectId: 'verified-settings', name: 'Bless replacement' }), /identity at the registered path changed/u);
    const reopened = new Database(store.databasePath);
    const project = reopened.prepare('SELECT name,git_identity FROM projects WHERE id=?').get('verified-settings') as { name: string; git_identity: string };
    assert.equal(project.name, 'Original');
    assert.equal(project.git_identity, preview.identity);
    assert.equal((reopened.prepare('SELECT count(*) AS n FROM session_associations WHERE project_id=?').get('verified-settings') as { n: number }).n, 1);
    assert.equal((reopened.prepare('SELECT count(*) AS n FROM refresh_provider_settings WHERE project_id=?').get('verified-settings') as { n: number }).n, 1);
    assert.equal((reopened.prepare('SELECT count(*) AS n FROM checkpoints WHERE project_id=?').get('verified-settings') as { n: number }).n, 1);
    reopened.close();
  } finally { store.close(); rmSync(temp, { recursive: true, force: true }); }
});

test('legacy settings previews pin the live repository without persisting unverified historic identity', () => {
  const temp = mkdtempSync(join(tmpdir(), 'memories-project-legacy-settings-'));
  const repository = join(temp, 'repository');
  const linkedWorktree = join(temp, 'linked-worktree');
  mkdirSync(repository);
  git(repository, 'init', '-q');
  git(repository, 'config', 'user.name', 'Memories test');
  git(repository, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repository, 'README.md'), 'fixture');
  git(repository, 'add', 'README.md');
  git(repository, 'commit', '-qm', 'fixture');
  git(repository, 'branch', '-M', 'main');
  git(repository, 'worktree', 'add', '-q', '-b', 'feature', linkedWorktree);
  const store = new MemoriesStore(join(temp, 'data'));
  try {
    store.registerProject({ id: 'legacy-settings', name: 'Legacy', gitRoot: repository });
    const legacyDb = new Database(store.databasePath);
    legacyDb.prepare('UPDATE projects SET git_identity=NULL WHERE id=?').run('legacy-settings');
    legacyDb.close();
    const preview = store.previewProjectUpdate({ projectId: 'legacy-settings' });
    assert.equal(preview.identityStatus, 'legacy-unverified');
    assert.ok(preview.identity, 'the current repository is pinned for this confirmation');
    store.updateProject({ projectId: 'legacy-settings', name: 'Legacy renamed', expectedRevision: preview.expectedRevision, expectedIdentity: preview.identity ?? undefined });
    const rootPreview = store.previewProjectUpdate({ projectId: 'legacy-settings', path: linkedWorktree });
    assert.equal(rootPreview.identityStatus, 'legacy-unverified');
    store.updateProject({ projectId: 'legacy-settings', path: linkedWorktree, expectedRevision: rootPreview.expectedRevision, expectedIdentity: rootPreview.identity ?? undefined });
    const db = new Database(store.databasePath);
    assert.equal((db.prepare('SELECT git_identity FROM projects WHERE id=?').get('legacy-settings') as { git_identity: unknown }).git_identity, null,
      'confirming the currently reachable repository does not invent historic evidence');
    db.close();
  } finally { store.close(); rmSync(temp, { recursive: true, force: true }); }
});

test('project settings reject canonical and linked-worktree aliases already owned by another project', () => {
  const temp = mkdtempSync(join(tmpdir(), 'memories-project-settings-alias-'));
  const repository = join(temp, 'repository');
  const linkedWorktree = join(temp, 'linked-worktree');
  const nested = join(linkedWorktree, 'nested');
  mkdirSync(repository);
  git(repository, 'init', '-q');
  git(repository, 'config', 'user.name', 'Memories test');
  git(repository, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repository, 'README.md'), 'fixture');
  git(repository, 'add', 'README.md');
  git(repository, 'commit', '-qm', 'fixture');
  git(repository, 'branch', '-M', 'main');
  git(repository, 'worktree', 'add', '-q', '-b', 'feature', linkedWorktree);
  mkdirSync(nested);
  const store = new MemoriesStore(join(temp, 'data'));
  try {
    const preview = store.previewBrowserProject({ path: repository });
    store.registerBrowserProject({ path: repository, id: 'settings-owner', name: 'Owner', branch: null, initialRefresh: false, expectedGitRoot: preview.gitRoot, expectedIdentity: preview.identity }, () => false);
    store.registerProject({ id: 'linked-alias', name: 'Linked alias', gitRoot: temp });
    const legacyDb = new Database(store.databasePath);
    legacyDb.prepare('UPDATE projects SET git_root = ?, git_identity = NULL WHERE id = ?').run(linkedWorktree, 'linked-alias');
    legacyDb.close();
    assert.throws(() => store.previewProjectUpdate({ projectId: 'settings-owner', path: linkedWorktree }), /already registered as linked-alias/u);
    assert.throws(() => store.updateProject({ projectId: 'settings-owner', path: linkedWorktree }), /already registered as linked-alias/u);
    assert.equal(store.getProject({ projectId: 'settings-owner' })?.gitRoot, repository);
  } finally { store.close(); rmSync(temp, { recursive: true, force: true }); }
});
