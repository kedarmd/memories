import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

export function inspectRepositoryPath(rawPath: string): { gitRoot: string; name: string; suggestedId: string; suggestedBranch: string | null } {
  const path = realpathSync(resolve(rawPath));
  if (!statSync(path).isDirectory()) throw new Error('Choose a repository directory.');
  let gitRoot: string;
  try { gitRoot = realpathSync(git(path, 'rev-parse', '--show-toplevel')); }
  catch { throw new Error('That directory is not inside a Git repository. Choose the repository or one of its nested directories.'); }
  const title = (basename(gitRoot) || 'project').slice(0, 160);
  const base = (title.toLowerCase().replace(/[^a-z0-9._:-]+/gu, '-').replace(/^[^a-z0-9]+/u, '') || 'project').slice(0, 100);
  let suggestedBranch: string | null = null;
  try {
    const remoteHead = git(gitRoot, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD');
    const branch = remoteHead.startsWith('origin/') ? remoteHead.slice('origin/'.length) : '';
    if (branch && git(gitRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`) === '') suggestedBranch = branch;
  } catch { suggestedBranch = null; }
  return { gitRoot, name: title, suggestedId: base, suggestedBranch };
}

export function repositoryIdentity(root: string): string {
  const canonicalRoot = realpathSync(resolve(root));
  const commonDir = realpathSync(resolve(canonicalRoot, git(canonicalRoot, 'rev-parse', '--git-common-dir')));
  const info = statSync(commonDir);
  return createHash('sha256').update(`${canonicalRoot}\0${commonDir}\0${info.dev}:${info.ino}`).digest('hex');
}

export function suggestUniqueProjectId(db: Database.Database, path: string): { suggestedId: string; conflictProjectId: string | null } {
  const existing = db.prepare('SELECT id,git_root FROM projects WHERE git_root IS NOT NULL').all() as Array<{ id: string; git_root: string }>;
  const conflict = existing.find((item) => {
    try {
      const existingRoot = inspectRepositoryPath(item.git_root).gitRoot;
      return existingRoot === path || hasSameGitIdentity(existingRoot, path);
    }
    catch { try { return realpathSync(resolve(item.git_root)) === path; } catch { return false; } }
  });
  if (conflict) return { suggestedId: conflict.id, conflictProjectId: conflict.id };
  const base = (basename(path).toLowerCase().replace(/[^a-z0-9._:-]+/gu, '-').replace(/^[^a-z0-9]+/u, '') || 'project').slice(0, 100);
  let candidate = base;
  for (let suffix = 2; db.prepare('SELECT 1 FROM projects WHERE id=?').get(candidate); suffix += 1) candidate = `${base}-${suffix}`;
  return { suggestedId: candidate, conflictProjectId: null };
}

export function findProjectRootConflict(db: Database.Database, projectId: string, proposedRoot: string, activeOnly = false): string | null {
  const query = activeOnly
    ? 'SELECT id,git_root FROM projects WHERE id<>? AND archived_at IS NULL AND git_root IS NOT NULL'
    : 'SELECT id,git_root FROM projects WHERE id<>? AND git_root IS NOT NULL';
  const existing = db.prepare(query).all(projectId) as Array<{ id: string; git_root: string }>;
  const conflict = existing.find((item) => {
    try {
      const existingRoot = inspectRepositoryPath(item.git_root).gitRoot;
      return existingRoot === proposedRoot || hasSameGitIdentity(existingRoot, proposedRoot);
    } catch {
      try { return realpathSync(resolve(item.git_root)) === proposedRoot; }
      catch { return false; }
    }
  });
  return conflict?.id ?? null;
}

export function hasLocalBranch(root: string, branch: string): boolean {
  try { git(root, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`); return true; }
  catch { return false; }
}

export function hasSameGitIdentity(currentRoot: string, proposedRoot: string): boolean {
  try {
    const currentCommon = realpathSync(resolve(currentRoot, git(currentRoot, 'rev-parse', '--git-common-dir')));
    const proposedCommon = realpathSync(resolve(proposedRoot, git(proposedRoot, 'rev-parse', '--git-common-dir')));
    return currentCommon === proposedCommon;
  } catch { return false; }
}
