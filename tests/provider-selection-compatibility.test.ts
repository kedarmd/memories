import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { linuxProcessIdentity, MemoriesStore } from '../src/storage.ts';

test('migration 0014 project-source grant survives same-model reconfiguration and remains usable after 0015 upgrade', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'memories-provider-selection-compat-'));
  const data = join(temp, 'data');
  const repo = join(temp, 'repo');
  const oldMigrations = join(temp, 'migrations-0014');
  mkdirSync(data, { mode: 0o700 });
  mkdirSync(repo, { mode: 0o700 });
  mkdirSync(join(oldMigrations, 'meta'), { recursive: true });
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'billing.ts'), 'export const invoiceEnabled = true;\n');
  git('add', 'billing.ts');
  git('commit', '-m', 'Initial billing evidence');

  const migrationSource = new URL('../drizzle/', import.meta.url);
  const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', migrationSource), 'utf8')) as {
    entries: Array<{ tag: string; idx: number }>;
  };
  journal.entries = journal.entries.filter(({ idx }) => idx <= 14);
  writeFileSync(join(oldMigrations, 'meta/_journal.json'), JSON.stringify(journal));
  for (const { tag } of journal.entries) copyFileSync(new URL(`${tag}.sql`, migrationSource), join(oldMigrations, `${tag}.sql`));

  const model = 'fixture-model';
  const selectionVersion = createHash('sha256').update(JSON.stringify(['codex-cli', model])).digest('hex');
  const canonicalRepo = realpathSync(repo);
  const directory = statSync(canonicalRepo, { bigint: true });
  const gitMetadata = lstatSync(join(canonicalRepo, '.git'), { bigint: true });
  const repositoryIdentity = [directory.dev, directory.ino, gitMetadata.dev, gitMetadata.ino, gitMetadata.isFile() ? gitMetadata.ctimeNs : 0n].join(':');
  const database = new Database(join(data, 'memories.sqlite'));
  migrate(drizzle(database), { migrationsFolder: oldMigrations });
  database.prepare('INSERT INTO projects(id,name,git_root,created_at) VALUES(?,?,?,?)').run('legacy-project', 'Legacy project', canonicalRepo, new Date().toISOString());
  database.prepare('INSERT INTO knowledge_projects(project_id,branch) VALUES(?,?)').run('legacy-project', 'main');
  database.prepare('INSERT INTO executor_settings(id,provider,model,consent_categories,enabled,updated_at) VALUES(1,?,?,?,1,?)')
    .run('codex-cli', model, '[]', new Date(Date.now() - 60_000).toISOString());
  database.prepare(`INSERT INTO refresh_provider_settings(project_id,model,categories,version,selection_version)
    VALUES(?,?,?,?,?)`).run('legacy-project', model, JSON.stringify({ categories: ['pinned-repository-source'], identity: repositoryIdentity }), 'legacy-grant-v1', selectionVersion);
  database.close();

  const store = new MemoriesStore(data); // Applies 0015 to the real 0014 database.
  try {
    const selection = store.executorSelection();
    assert.equal(selection?.selectionVersion, selectionVersion, 'provider/model identity remains compatible with the stored grant');
    assert.ok(store.knowledge.inspectStored({ projectId: 'legacy-project' }), 'the migrated project remains inspectable');

    store.configureExecutor({ provider: 'codex-cli', model, consentCategories: [], enabled: true });
    store.knowledge.executorChanged(store.executorSelection());
    const retainedGrant = new Database(join(data, 'memories.sqlite'));
    assert.equal((retainedGrant.prepare('SELECT version FROM refresh_provider_settings WHERE project_id=?').get('legacy-project') as {version: string} | undefined)?.version,
      'legacy-grant-v1', 'reapplying the same global model does not erase Batch B project consent');
    retainedGrant.close();

    store.configureExecutor({ provider: 'codex-cli', model, consentCategories: ['checkpoint-text'], enabled: true });
    store.knowledge.executorChanged(store.executorSelection());
    const afterCategoryChange = new Database(join(data, 'memories.sqlite'));
    assert.equal((afterCategoryChange.prepare('SELECT version FROM refresh_provider_settings WHERE project_id=?').get('legacy-project') as {version: string} | undefined)?.version,
      'legacy-grant-v1', 'checkpoint-text consent changes do not silently revoke the separate repository-source grant');
    afterCategoryChange.close();

    const queued = await store.knowledge.enqueue({ projectId: 'legacy-project', mode: 'provider', paths: ['billing.ts'] }, () => false);
    assert.ok(queued);
    const running = await store.knowledge.runNext();
    assert.equal(typeof running, 'object', 'the existing project grant authorizes a provider refresh attempt after upgrade');
    assert.equal((running as { jobId: string }).jobId, queued.jobId);
    const attemptId = (running as { attemptId: string }).attemptId;
    const startTime = linuxProcessIdentity(process.pid);
    assert.ok(startTime);
    store.knowledge.setRunner(attemptId, process.pid, startTime);
    const work = store.knowledge.providerWork('legacy-project', queued.jobId, attemptId);
    assert.equal(work.model, model);
    assert.deepEqual(work.paths.map(({ path }) => path), ['billing.ts']);
    store.knowledge.clearRunner(attemptId);
  } finally { store.close(); }
});
