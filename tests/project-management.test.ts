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
    const duplicate = store.previewBrowserProject({ path: repository });
    assert.equal(duplicate.conflictProjectId, 'repo-memory');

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
