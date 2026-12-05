import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type Database from 'better-sqlite3';
import { configurePrimary, configureRefreshProvider, requestRefresh, projectScope, refreshScope, inspectRefresh, knowledgeInspect, knowledgeSearch, resolveKnowledgeReview } from './knowledge-contracts.ts';
import type { GitSnapshot, KnowledgeDocument, KnowledgeSection, RefreshProviderWork, RefreshProposal } from './knowledge-contracts.ts';
import { analyzeGit, pinPrimary } from './knowledge-git.ts';
import { parseRefreshManifest, validateRefreshProposal } from './knowledge-provider-input.ts';
import { searchKnowledge } from './knowledge-search.ts';
import { deriveAnalysisGroups, nextAnalysisBatch, type AnalysisGroup } from './knowledge-topology.ts';

type Settings = {
  branch: string;
  revision: number;
  verified_branch: string | null;
  verified_commit: string | null;
  verified_job: string | null;
  git_root: string;
};
type Job = {
  id: string;
  project_id: string;
  branch: string;
  revision: number;
  commit_id: string | null;
  base_job: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'review-required' | 'dismissed';
  attempts: number;
  snapshot: string | null;
  error: string | null;
  provider_consent: string | null;
  provider_proposal: string | null;
  source_scope: string | null;
};

type ProviderSettings = { model: string; categories: string; version: string; selection_version: string | null };
type RepositoryGrant = { categories: string[]; identity: string };
type StoredRefreshEvidence = { mode: string; coverage: 'complete' | 'partial'; notes: string[] };
type StoredRefreshAttempt = { ordinal: number; status: string; startedAt: string; finishedAt: string | null; error: string | null };
type StoredRefreshActivity = {
  id: string; status: string; commitId: string | null; error: string | null; createdAt: string;
  mode: 'local' | 'provider'; sourceScope: string[] | null; evidence: StoredRefreshEvidence | null;
  attempts: StoredRefreshAttempt[];
};

function repositoryIdentity(root: string): string {
  if (!isAbsolute(root) || realpathSync(root) !== root) throw new Error('Repository-source consent requires a canonical absolute worktree root');
  const directory = statSync(root, { bigint: true });
  const git = lstatSync(join(root, '.git'), { bigint: true });
  if (!directory.isDirectory() || (!git.isDirectory() && !git.isFile())) {
    throw new Error('Repository-source consent requires an ordinary Git directory or linked worktree pointer');
  }
  return [directory.dev, directory.ino, git.dev, git.ino, git.isFile() ? git.ctimeNs : 0n].join(':');
}
type Runner = { runner_id: string; runner_pid: number; runner_start_time: string; manifest: string | null };
export type RefreshRunner = { jobId: string; attemptId: string; projectId: string };

export class KnowledgeStore {
  readonly #db: Database.Database;

  readonly #redact: (text: string) => string;

  constructor(db: Database.Database, redact: (text: string) => string) {
    this.#db = db;
    this.#redact = redact;
  }

  migrateLegacyRecords(): void {
    const rows = this.#db.prepare('SELECT project_id,id,category,markdown,citation,document_key,title,source_paths,review_evidence FROM knowledge_sections')
      .all() as Array<{ project_id: string; id: string; category: string; markdown: string; citation: string; document_key: string | null; title: string | null; source_paths: string | null; review_evidence: string | null }>;
    this.#db.transaction(() => {
      for (const row of rows) {
        let citation: KnowledgeSection['citation'] | undefined;
        try { citation = JSON.parse(row.citation) as GitSnapshot['sections'][number]['citation']; }
        catch { citation = undefined; }
        const legacyInventoryId = citation?.path
          ? `section_${createHash('sha256').update(citation.path).digest('hex').slice(0, 24)}` : '';
        if (row.id === legacyInventoryId && /^#{3} .+\n/u.test(row.markdown) && citation) {
          this.#db.prepare(`INSERT OR IGNORE INTO knowledge_inventory(project_id,path,blob,category,markdown,citation)
            VALUES(?,?,?,?,?,?)`).run(row.project_id, citation.path, citation.blob, row.category, row.markdown, row.citation);
          this.#db.prepare('DELETE FROM knowledge_sections WHERE project_id=? AND id=?').run(row.project_id, row.id);
          continue;
        }
        const heading = /^#{1,6}\s+(.+)$/mu.exec(row.markdown)?.[1]?.trim() ?? row.id;
        let sourcePaths: string[] = [];
        try {
          const evidence = row.review_evidence ? JSON.parse(row.review_evidence) as { citations?: Array<{ path?: string }> } : null;
          sourcePaths = [...new Set((evidence?.citations ?? []).flatMap(({ path }) => path ? [path] : []))];
        } catch { sourcePaths = []; }
        if (!sourcePaths.length && citation?.path) sourcePaths = [citation.path];
        this.#db.prepare(`UPDATE knowledge_sections SET document_key=coalesce(document_key,id),
          title=coalesce(title,?),source_paths=coalesce(source_paths,?) WHERE project_id=? AND id=?`)
          .run(heading, JSON.stringify(sourcePaths), row.project_id, row.id);
      }
    }).immediate();
  }

  #settings(projectId: string): Settings | undefined {
    return this.#db.prepare(`SELECT k.*, p.git_root FROM knowledge_projects k
      JOIN projects p ON p.id=k.project_id WHERE k.project_id=?`).get(projectId) as Settings | undefined;
  }

  configure(raw: unknown) {
    const { projectId, branch } = configurePrimary.parse(raw);
    const localBranch = branch.replace(/^refs\/heads\//u, '');
    if (!localBranch || localBranch.startsWith('refs/') || localBranch.startsWith('-') || branch.startsWith('refs/') && !branch.startsWith('refs/heads/') ||
        /[\u0000-\u0020\u007f~^:?*\[\\]|\.\.|@\{/u.test(localBranch) ||
        localBranch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) {
      throw new Error('Select a valid local branch name or refs/heads/... ref');
    }
    const root = this.#db.prepare('SELECT git_root FROM projects WHERE id=?').get(projectId) as {git_root: string | null} | undefined;
    if (!root?.git_root) throw new Error('Project must be registered with a Git root');
    this.#db.prepare(`INSERT INTO knowledge_projects(project_id,branch) VALUES(?,?)
      ON CONFLICT(project_id) DO UPDATE SET branch=excluded.branch, revision=revision+1
      WHERE branch<>excluded.branch`).run(projectId, localBranch);
    return { projectId, branch: localBranch };
  }

  #provider(projectId: string): ProviderSettings | undefined {
    return this.#db.prepare('SELECT model,categories,version,selection_version FROM refresh_provider_settings WHERE project_id=?')
      .get(projectId) as ProviderSettings | undefined;
  }

  configureProvider(raw: unknown, executor: { model: string; selectionVersion: string } | null) {
    const { projectId, model: requestedModel, consentCategories } = configureRefreshProvider.parse(raw);
    if (!executor) throw new Error('Configure the global Codex provider/model before granting project-source consent');
    if (requestedModel && requestedModel !== executor.model) throw new Error('Project refresh must use the globally configured executor model');
    const model = executor.model;
    const settings = this.#settings(projectId);
    if (!settings) throw new Error('Configure the primary branch before granting repository-source consent');
    const identity = repositoryIdentity(settings.git_root);
    return this.#db.transaction(() => {
      const existing = this.#provider(projectId);
      const grant: RepositoryGrant = { categories: consentCategories, identity };
      const categories = JSON.stringify(grant);
      const changed = existing?.model !== model || existing.categories !== categories || existing.selection_version !== executor.selectionVersion;
      const version = changed ? randomUUID() : existing.version;
      if (changed) {
        this.#db.prepare(`INSERT INTO refresh_provider_settings(project_id,model,categories,version,selection_version) VALUES(?,?,?,?,?)
          ON CONFLICT(project_id) DO UPDATE SET model=excluded.model,categories=excluded.categories,version=excluded.version,
            selection_version=excluded.selection_version`)
          .run(projectId, model, categories, version, executor.selectionVersion);
        this.#revokeProviderJobs(projectId, 'Project source consent or global executor changed');
      }
      return { projectId, provider: 'codex-cli', model, consentCategories, consentVersion: version, changed };
    }).immediate();
  }

  disableProvider(raw: unknown) {
    const { projectId } = projectScope.parse(raw);
    return this.#db.transaction(() => {
      this.#db.prepare('DELETE FROM refresh_provider_settings WHERE project_id=?').run(projectId);
      this.#revokeProviderJobs(projectId, 'Project repository-source consent was revoked');
      return { projectId, enabled: false };
    }).immediate();
  }

  executorChanged(configuration: { model: string; selectionVersion: string } | null, excludedProject?: string) {
    const grants = this.#db.prepare('SELECT project_id,model,selection_version FROM refresh_provider_settings').all() as Array<{project_id: string; model: string; selection_version: string | null}>;
    for (const grant of grants) {
      if (grant.project_id !== excludedProject && configuration && grant.model === configuration.model && grant.selection_version === configuration.selectionVersion) continue;
      this.#db.prepare('DELETE FROM refresh_provider_settings WHERE project_id=?').run(grant.project_id);
      this.#revokeProviderJobs(grant.project_id, configuration ? 'Global executor model changed' : 'Global executor was disabled');
    }
  }

  #revokeProviderJobs(projectId: string, reason: string) {
    const jobs = this.#db.prepare(`SELECT * FROM refresh_jobs WHERE project_id=?
      AND provider_consent IS NOT NULL AND status IN ('queued','running')`).all(projectId) as Job[];
    for (const job of jobs) {
      const message = `${reason}. Inspect this job and request a new refresh explicitly.`;
      if (job.status === 'running') this.#finishAttempt(job, 'review-required', message);
      this.#markReview(job, message);
    }
  }

  async enqueue(raw: unknown, cancelled: () => boolean) {
    const { projectId, mode = 'local', paths } = requestRefresh.parse(raw);
    const grant = mode === 'provider' ? this.#provider(projectId) : undefined;
    const consent = grant?.version ?? null;
    if (mode === 'provider' && !grant) throw new Error('Explicit repository-source consent is required for provider refresh');
    const settings = this.#settings(projectId);
    if (!settings) throw new Error('Configure a primary branch before requesting refresh');
    let commit: string | null = null;
    try { commit = await pinPrimary(settings.git_root, settings.branch); } catch { /* Persist the blocked scope for inspection. */ }
    if (cancelled()) throw new Error('Refresh request cancelled before queue commit');
    return this.#db.transaction(() => {
      const current = this.#settings(projectId);
      if (!current || current.revision !== settings.revision) throw new Error('Primary branch configuration changed. Request refresh again.');
      if (grant && (this.#provider(projectId)?.version !== consent ||
        (JSON.parse(grant.categories) as RepositoryGrant).identity !== repositoryIdentity(current.git_root))) {
        throw new Error('Repository identity or source consent changed');
      }
      const pending = this.#db.prepare(`SELECT id FROM refresh_jobs WHERE project_id=? AND revision=? AND commit_id IS ?
        AND source_scope IS ? AND provider_consent IS ? AND (status IN ('queued','running')
          OR (provider_proposal IS NOT NULL AND (
            (status='review-required' AND base_job IS ?)
            OR (status='completed' AND ?='local' AND commit_id IS ? AND (id IS ? OR EXISTS (
              SELECT 1 FROM knowledge_sections AS k WHERE k.project_id=refresh_jobs.project_id
                AND json_extract(k.review_evidence,'$.jobId')=refresh_jobs.id
            )))
          )))
        ORDER BY created_at DESC LIMIT 1`).get(projectId, current.revision, commit, paths ? JSON.stringify(paths) : null, consent, current.verified_job, mode, current.verified_commit, current.verified_job) as {id: string} | undefined;
      if (pending) return this.inspectJob({ projectId, jobId: pending.id });
      this.#checkQueue();
      const jobId = `refresh_${randomUUID()}`;
      this.#db.prepare(`INSERT INTO refresh_jobs(id,project_id,branch,revision,commit_id,status,error,created_at,provider_consent,source_scope)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(jobId, projectId, current.branch, current.revision, commit, commit ? 'queued' : 'failed',
        commit ? null : 'Cannot resolve the configured local branch to a commit. Check the registered workspace and branch, then retry.', new Date().toISOString(), consent, paths ? JSON.stringify([...paths].sort()) : null);
      return this.inspectJob({ projectId, jobId });
    }).immediate();
  }

  #checkQueue() {
    const { count } = this.#db.prepare("SELECT count(*) AS count FROM refresh_jobs WHERE status IN ('queued','running')").get() as {count: number};
    if (count >= 100) throw new Error('Refresh queue limit reached');
  }

  #job(projectId: string, jobId: string): Job | undefined {
    return this.#db.prepare('SELECT * FROM refresh_jobs WHERE project_id=? AND id=?').get(projectId, jobId) as Job | undefined;
  }

  inspectJob(raw: unknown) {
    const { projectId, jobId, offset = 0 } = inspectRefresh.parse(raw);
    const job = this.#job(projectId, jobId);
    if (!job) return null;
    const { snapshot } = job;
    const parsedSnapshot = snapshot ? JSON.parse(snapshot) as GitSnapshot : null;
    const { sections, ...evidence } = parsedSnapshot ?? { sections: [] };
    const providerProposal = job.provider_proposal ? JSON.parse(job.provider_proposal) as RefreshProposal : null;
    if (providerProposal) {
      const attempt = this.#db.prepare('SELECT manifest,input_bytes FROM refresh_attempts WHERE job_id=? ORDER BY ordinal DESC LIMIT 1')
        .get(jobId) as { manifest: string | null; input_bytes: number | null } | undefined;
      let manifest: ReturnType<typeof parseRefreshManifest> | null = null;
      try { manifest = attempt?.manifest ? parseRefreshManifest(JSON.parse(attempt.manifest) as unknown) : null; } catch { manifest = null; }
      const pinnedEntries = new Map((parsedSnapshot?.sections ?? []).map(({ citation }) => [citation.path, citation.blob]));
      const evidencePaths = new Set(providerProposal.sections.flatMap(({ citations }) => citations
        .filter(({ path, blob }) => pinnedEntries.get(path) === blob).map(({ path }) => path)));
      const inventoryFiles = Math.max(this.#inventory(projectId).length, parsedSnapshot?.sections.length ?? 0, manifest?.coverage?.inventoryFiles ?? 0);
      const eligibleFiles = parsedSnapshot?.sections.length || inventoryFiles;
      const inputOmissions = manifest
        ? [...manifest.omissions,
          ...(manifest.omittedPaths?.length ? [`Not supplied in this batch: ${manifest.omittedPaths.join(', ')}.`] : []),
          ...(manifest.deferredPaths?.length ? [`Eligible paths deferred to later batches: ${manifest.deferredPaths.join(', ')}.`] : [])]
        : ['Authorized provider-input manifest is unavailable.'];
      const batchFiles = manifest?.batchPaths?.length ?? manifest?.sources.length ?? 0;
      const suppliedFiles = manifest?.coverage?.suppliedFiles ?? manifest?.sources.length ?? 0;
      const nonBatchOmissions = inputOmissions.filter((note) => !/outside this batch|other groups are outside/iu.test(note));
      const settings = this.#settings(projectId);
      const branchChanged = Boolean(settings?.verified_commit && settings.verified_branch !== settings.branch);
      const review = this.#db.prepare('SELECT resolution FROM knowledge_reviews WHERE id=?').get(jobId) as { resolution: string | null } | undefined;
      const pending = job.status === 'review-required' && !review?.resolution;
      const projectVerification = this.#coverage(projectId).verification;
      Object.assign(providerProposal, { coverage: {
        inventory: { status: branchChanged ? 'partial' : parsedSnapshot?.coverage ?? 'unknown',
          eligibleFiles, totalFiles: inventoryFiles, omissions: [...(parsedSnapshot?.notes ?? []), ...(branchChanged
            ? ['Inventory reflects the last verified branch, not the currently configured branch.'] : [])] },
        providerInput: { status: !manifest ? 'none' : Boolean(job.source_scope || suppliedFiles < batchFiles || batchFiles < inventoryFiles || manifest.omittedPaths?.length || nonBatchOmissions.length) ? 'partial' : 'complete',
          sourceFiles: suppliedFiles,
          inputBytes: attempt?.input_bytes ?? manifest?.inputBytes ?? 0, omissions: inputOmissions },
        documentation: { status: providerProposal.sections.length ? 'partial' : 'none', acceptedDocuments: this.#documents(projectId).length,
          citedFiles: evidencePaths.size, totalEligibleFiles: inventoryFiles,
          omissions: ['Citation counts show linked source paths; they do not measure semantic documentation completeness.'] },
        verification: { status: pending ? 'partial' : projectVerification.status,
          sourceValidatedDocuments: projectVerification.sourceValidatedDocuments,
          humanAcceptedDocuments: projectVerification.humanAcceptedDocuments,
          proposedDocuments: pending ? providerProposal.sections.length : 0 },
      } });
    }
    const { count: changeCount } = this.#db.prepare('SELECT count(*) AS count FROM knowledge_changes WHERE job_id=?')
      .get(jobId) as {count: number};
    return {
      jobId: job.id, projectId: job.project_id, branch: job.branch, pinnedCommit: job.commit_id,
      mode: job.provider_consent ? 'provider' : 'local',
      sourceScope: job.source_scope ? JSON.parse(job.source_scope) as string[] : null,
      providerProposal,
      semanticReconciliation: providerProposal?.observations.length ? 'proposed-unverified' : null,
      status: job.status, attemptCount: job.attempts, error: job.error, evidence: snapshot ? evidence : null,
      changes: this.#db.prepare('SELECT * FROM knowledge_changes WHERE job_id=? ORDER BY section_id LIMIT 20 OFFSET ?').all(jobId, offset),
      attempts: this.#db.prepare('SELECT ordinal,status,started_at,finished_at,error,manifest,provider_started_at,input_bytes,output_bytes FROM refresh_attempts WHERE job_id=? ORDER BY ordinal').all(jobId),
      proposedSections: sections.slice(offset, offset + 20),
      proposalCount: sections.length, changeCount, offset,
      nextOffset: offset + 20 < Math.max(sections.length, changeCount) ? offset + 20 : null,
      review: this.#db.prepare('SELECT * FROM knowledge_reviews WHERE id=?').get(jobId) ?? null,
    };
  }

  async retry(raw: unknown, cancelled: () => boolean) {
    const { projectId, jobId } = refreshScope.parse(raw);
    const job = this.#job(projectId, jobId);
    const settings = this.#settings(projectId);
    if (!job || !settings || settings.revision !== job.revision) throw new Error('Request a refresh against the current primary branch');
    if ((job.status !== 'failed' && !(job.provider_consent && job.status === 'review-required' && !job.provider_proposal)) || job.attempts >= 3) throw new Error('Only failed jobs below the retry limit can be retried');
    const commit = job.commit_id ?? await pinPrimary(settings.git_root, job.branch);
    if (cancelled()) throw new Error('Retry cancelled before queue commit');
    return this.#db.transaction(() => {
      if (this.#settings(projectId)?.revision !== job.revision) throw new Error('Primary branch configuration changed');
      if (job.provider_consent && this.#provider(projectId)?.version !== job.provider_consent) {
        throw new Error('Repository-source consent changed. Request a new refresh explicitly.');
      }
      this.#checkQueue();
      const result = this.#db.prepare(`UPDATE refresh_jobs SET status='queued',commit_id=?,error=NULL,snapshot=NULL
        WHERE id=? AND status=? AND attempts=?`).run(commit, jobId, job.status, job.attempts);
      if (result.changes !== 1) throw new Error('Refresh job changed during retry');
      this.#db.prepare('DELETE FROM knowledge_reviews WHERE id=?').run(jobId);
      return this.inspectJob({ projectId, jobId });
    }).immediate();
  }

  queued(): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM refresh_jobs WHERE status='queued' LIMIT 1").get());
  }

  recover(cleanup: (attemptId: string) => void = () => {}) {
    const interrupted = this.#db.prepare(`SELECT job_id,runner_id FROM refresh_attempts WHERE runner_active=1 AND runner_id IS NOT NULL`)
      .all() as Array<{ job_id: string; runner_id: string }>;
    for (const { runner_id, job_id } of interrupted) {
      cleanup(runner_id);
      this.failProvider(job_id,
        runner_id, 'Core stopped before the provider outcome was confirmed. Inspect and retry explicitly.', true);
      this.clearRunner(runner_id);
    }
    const error = 'Core interrupted local Git analysis. Retry explicitly.';
    this.#db.transaction(() => {
      this.#db.prepare("UPDATE refresh_attempts SET status='failed', finished_at=?, error=? WHERE status='running'")
        .run(new Date().toISOString(), error);
      this.#db.prepare("UPDATE refresh_jobs SET status='failed', error=? WHERE status='running'").run(error);
    }).immediate();
  }

  #processedProviderPaths(projectId: string, commit: string, explicitScope: string[] | null): Set<string> {
    const rows = this.#db.prepare(`SELECT a.manifest FROM refresh_jobs j
      JOIN refresh_attempts a ON a.job_id=j.id AND a.ordinal=j.attempts
      LEFT JOIN knowledge_reviews r ON r.id=j.id
      WHERE j.project_id=? AND j.commit_id=? AND j.provider_consent IS NOT NULL
        AND j.source_scope IS ?
        AND j.status='completed' AND ((j.provider_proposal IS NOT NULL AND r.resolution='accept')
          OR (j.provider_proposal IS NULL AND a.provider_started_at IS NULL))
        AND a.manifest IS NOT NULL`).all(projectId, commit, explicitScope ? JSON.stringify([...explicitScope].sort()) : null) as Array<{ manifest: string }>;
    const result = new Set<string>();
    for (const row of rows) {
      try {
        const manifest = JSON.parse(row.manifest) as { sources?: Array<{ path?: string }>; batchPaths?: string[]; omittedPaths?: string[]; deferredPaths?: string[] };
        if (Array.isArray(manifest.deferredPaths)) {
          for (const source of manifest.sources ?? []) if (source.path) result.add(source.path);
          const deferred = new Set(manifest.deferredPaths);
          for (const path of manifest.omittedPaths ?? []) if (!deferred.has(path)) result.add(path);
        } else {
          // Legacy manifests treated every path in the completed batch as terminal.
          for (const path of manifest.batchPaths ?? []) if (path) result.add(path);
          for (const source of manifest.sources ?? []) if (source.path) result.add(source.path);
        }
      } catch { /* Malformed legacy manifests do not count as covered input. */ }
    }
    return result;
  }

  #providerGroups(
    projectId: string,
    commit: string,
    snapshot: GitSnapshot,
    previous: GitSnapshot | null,
    explicitScope: string[] | null,
  ): AnalysisGroup[] {
    let candidatePaths = snapshot.sections.map(({ citation }) => citation.path);
    if (!explicitScope && snapshot.mode === 'incremental' && previous) {
      const prior = new Map(previous.sections.map(({ citation }) => [citation.path, citation.blob]));
      candidatePaths = snapshot.sections.filter(({ citation }) => prior.get(citation.path) !== citation.blob).map(({ citation }) => citation.path);
    }
    const groups = deriveAnalysisGroups(candidatePaths);
    const processed = this.#processedProviderPaths(projectId, commit, explicitScope);
    return nextAnalysisBatch(groups, processed, 4, 16);
  }

  async runNext(): Promise<boolean | RefreshRunner> {
    const job = this.#db.transaction(() => {
      const next = this.#db.prepare("SELECT * FROM refresh_jobs WHERE status='queued' ORDER BY created_at,rowid LIMIT 1").get() as Job | undefined;
      if (!next) return undefined;
      const settings = this.#settings(next.project_id);
      const baseJob = settings?.verified_job ?? null;
      this.#db.prepare("UPDATE refresh_jobs SET status='running',attempts=attempts+1,base_job=? WHERE id=?").run(baseJob, next.id);
      const ordinal = next.attempts + 1;
      this.#db.prepare("INSERT INTO refresh_attempts(job_id,ordinal,status,started_at) VALUES(?,?,'running',?)")
        .run(next.id, ordinal, new Date().toISOString());
      return { ...next, base_job: baseJob, attempts: ordinal };
    }).immediate();
    if (!job) return false;
    try {
      const settings = this.#settings(job.project_id);
      if (!settings || settings.revision !== job.revision || !job.commit_id) throw new Error('Refresh scope changed. Request a new refresh.');
      const accepted = settings.verified_job ? this.#job(job.project_id, settings.verified_job) : undefined;
      const acceptedNotes = accepted?.snapshot ? (JSON.parse(accepted.snapshot) as GitSnapshot).notes : [];
      const previous: GitSnapshot | null = settings.verified_commit && settings.verified_branch === job.branch
        ? { base: null, commit: settings.verified_commit, mode: 'initial', coverage: 'complete', notes: acceptedNotes, sections: this.#inventory(job.project_id) }
        : null;
      const sourceScope = job.source_scope ? JSON.parse(job.source_scope) as string[] : undefined;
      const snapshot = await analyzeGit(settings.git_root, job.commit_id, previous, sourceScope);
      const ref = await pinPrimary(settings.git_root, job.branch).catch(() => null);
      return this.#db.transaction(() => {
        this.#assertCurrent(job, 'running');
        const reasons = [
          ref !== job.commit_id ? 'Primary ref moved or became unavailable during analysis.' : null,
          snapshot.coverage === 'partial' && !sourceScope ? 'Evidence coverage is partial.' : null,
          snapshot.mode === 'fallback' || settings.verified_commit && settings.verified_branch !== job.branch
            ? 'Previous evidence could not be carried forward by ancestry on the configured branch.' : null,
          this.#decisionReview(job.project_id, previous, snapshot),
        ].filter((entry): entry is string => Boolean(entry));
        const reason = reasons.length ? reasons.join(' ') : null;
        if (job.provider_consent && ref === job.commit_id) {
          if (this.#provider(job.project_id)?.version !== job.provider_consent) throw new Error('Repository-source consent changed');
          const groups = this.#providerGroups(job.project_id, job.commit_id!, snapshot, previous, sourceScope ?? null);
          if (!groups.length) {
            const noEvidence = snapshot.sections.length
              ? 'No additional pinned source paths remain for provider analysis at this commit. Inventory and prior proposals are preserved.'
              : 'No eligible source sections are available for provider refresh.';
            const reviewReason = reasons.filter((entry) => entry !== 'Evidence coverage is partial.').join(' ') || null;
            if (reviewReason) this.#markReview(job, reviewReason, snapshot);
            else if (snapshot.coverage === 'complete' && !reason) this.#publish(job, snapshot, 'Complete pinned Git inventory; no additional provider input remained');
            else this.#db.prepare("UPDATE refresh_jobs SET status='completed',snapshot=?,error=? WHERE id=?")
              .run(JSON.stringify({ ...snapshot, sections: [] }), reason ?? noEvidence, job.id);
            this.#finishAttempt(job, reviewReason ? 'review-required' : 'completed', reviewReason ?? reason ?? noEvidence);
            return true;
          }
          const attemptId = `refresh_at_${randomUUID()}`;
          this.#db.prepare('UPDATE refresh_jobs SET snapshot=?,error=? WHERE id=?').run(JSON.stringify(snapshot), reason, job.id);
          this.#db.prepare('UPDATE refresh_attempts SET runner_id=? WHERE job_id=? AND ordinal=?').run(attemptId, job.id, job.attempts);
          return { jobId: job.id, projectId: job.project_id, attemptId };
        }
        if (reason) this.#markReview(job, reason, snapshot);
        else this.#publish(job, snapshot, 'Ancestry and pinned Git tree evidence');
        this.#finishAttempt(job, reason ? 'review-required' : 'completed', reason);
        return true;
      }).immediate();
    } catch {
      const error = 'Pinned Git analysis failed or its scope changed. Verify the local ref and retry or request a new refresh.';
      this.#db.transaction(() => {
        const changed = this.#db.prepare(`UPDATE refresh_jobs SET status='failed',error=? WHERE id=? AND status='running' AND attempts=?`)
          .run(error, job.id, job.attempts);
        if (changed.changes === 1) this.#finishAttempt(job, 'failed', error);
      }).immediate();
    }
    return true;
  }

  #markReview(job: Job, reason: string, snapshot?: GitSnapshot) {
    this.#db.prepare("UPDATE refresh_jobs SET status='review-required',snapshot=coalesce(?,snapshot),error=? WHERE id=?")
      .run(snapshot ? JSON.stringify(snapshot) : null, reason, job.id);
    this.#db.prepare('INSERT INTO knowledge_reviews(id,reason) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET reason=excluded.reason')
      .run(job.id, reason);
  }

  pendingRunners(): Array<{ pid: number; startTime: string | null }> {
    return this.#db.prepare(`SELECT runner_pid AS pid,runner_start_time AS startTime FROM refresh_attempts
      WHERE runner_active=1 AND runner_pid>1`).all() as Array<{ pid: number; startTime: string | null }>;
  }

  setRunner(attemptId: string, pid: number, startTime: string) {
    const update = this.#db.prepare(`UPDATE refresh_attempts SET runner_pid=?,runner_start_time=?,runner_active=1
      WHERE runner_id=? AND status='running' AND runner_active=0`).run(pid, startTime, attemptId);
    if (update.changes !== 1) throw new Error('Refresh runner is no longer eligible');
  }

  clearRunner(attemptId: string) {
    this.#db.prepare('UPDATE refresh_attempts SET runner_active=0 WHERE runner_id=?').run(attemptId);
  }

  runnerMatches(attemptId: string, pid: number) {
    return Boolean(this.#db.prepare(`SELECT 1 FROM refresh_attempts WHERE runner_id=? AND runner_pid=?
      AND status='running' AND runner_active=1`).get(attemptId, pid));
  }

  #providerState(projectId: string, jobId: string, attemptId: string) {
    const job = this.#job(projectId, jobId);
    const settings = this.#settings(projectId);
    const consent = this.#provider(projectId);
    const selection = this.#db.prepare('SELECT provider,model FROM executor_settings WHERE id=1 AND enabled=1').get() as {provider: string; model: string} | undefined;
    const selectionVersion = selection ? createHash('sha256').update(JSON.stringify([selection.provider, selection.model])).digest('hex') : null;
    const attempt = this.#db.prepare(`SELECT * FROM refresh_attempts WHERE job_id=? AND runner_id=?
      AND status='running' AND runner_active=1`).get(jobId, attemptId) as Runner | undefined;
    if (!job?.commit_id || !job.snapshot || !settings || !consent || consent.version !== job.provider_consent || !attempt ||
        selection?.provider !== 'codex-cli' || selection.model !== consent.model || consent.selection_version !== selectionVersion) {
      throw new Error('Refresh attempt or repository-source consent is no longer active');
    }
    this.#assertCurrent(job, 'running');
    const grant = JSON.parse(consent.categories) as RepositoryGrant;
    if (grant.identity !== repositoryIdentity(settings.git_root)) throw new Error('Repository identity changed; explicitly review source consent again');
    return { job, settings, consent, attempt, grant, commit: job.commit_id, snapshot: JSON.parse(job.snapshot) as GitSnapshot };
  }

  providerWork(projectId: string, jobId: string, attemptId: string): RefreshProviderWork {
    const { job, consent, settings, commit, snapshot, grant } = this.#providerState(projectId, jobId, attemptId);
    const previousSections = this.#inventory(projectId);
    const previousSnapshot: GitSnapshot | null = settings.verified_commit
      ? { base: null, commit: settings.verified_commit, mode: 'initial', coverage: 'complete', notes: [], sections: previousSections }
      : null;
    const explicitScope = job.source_scope ? JSON.parse(job.source_scope) as string[] : null;
    const analysisGroups = this.#providerGroups(projectId, commit, snapshot, previousSnapshot, explicitScope);
    const selectedPaths = new Set(analysisGroups.flatMap(({ paths }) => paths));
    const selected = snapshot.sections.filter(({ citation }) => selectedPaths.has(citation.path));
    if (!selected.length) throw new Error('No additional bounded source group remains for this provider refresh');
    const decisions = grant.categories.includes('historical-decision-proposals')
      ? this.#providerDecisions(projectId, selectedPaths) : [];
    const allDocuments = this.#documents(projectId);
    const relevant = new Set(allDocuments.filter((document) =>
      document.sourcePaths.some((path) => selectedPaths.has(path)) ||
      document.citations?.some(({ path }) => selectedPaths.has(path)) || selectedPaths.has(document.citation.path))
      .map(({ documentKey }) => documentKey));
    const parents = new Map(allDocuments.map(({ documentKey, parentId }) => [documentKey, parentId]));
    for (const key of [...relevant]) {
      let parent = parents.get(key);
      while (parent && !relevant.has(parent)) { relevant.add(parent); parent = parents.get(parent); }
    }
    const existingDocuments = allDocuments.filter(({ documentKey }) => relevant.has(documentKey)).map(({ documentKey, parentId, title, category, markdown, citation, sourcePaths, citations }) => ({
      documentKey, parentId, title, category, markdown, sourcePaths,
      revisionHash: createHash('sha256').update(JSON.stringify([documentKey, parentId, title, category, markdown, citation, sourcePaths, citations ?? null])).digest('hex'),
    }));
    return { projectId, jobId, attemptId, commit, root: settings.git_root, model: consent.model,
      consentVersion: consent.version, paths: selected.map(({ citation }) => citation), analysisGroups,
      inventoryFileCount: snapshot.sections.length, analysisGroupCount: deriveAnalysisGroups(snapshot.sections.map(({ citation }) => citation.path)).length,
      decisions, existingDocuments };
  }

  #providerDecisions(projectId: string, paths: Set<string>): RefreshProviderWork['decisions'] {
    type Claim = { kind: string; text: string; sourceReferences: string[] };
    const proposals = this.#db.prepare(`SELECT p.id,p.payload,c.sources FROM extraction_proposals p
      JOIN checkpoints c ON c.id=p.checkpoint_id AND c.project_id=p.project_id AND c.task_id=p.task_id
      WHERE p.project_id=? ORDER BY p.created_at DESC,p.id LIMIT 30`).all(projectId) as Array<{ id: string; payload: string; sources: string }>;
    return proposals.flatMap(({ id, payload, sources }) => {
      const allowed = new Set((JSON.parse(sources) as Array<{ kind: string; reference: string }>)
        .filter(({ kind, reference }) => kind === 'file' && paths.has(reference)).map(({ reference }) => reference));
      const claim = (JSON.parse(payload) as { claims: Claim[] }).claims.find(({ kind, sourceReferences }) =>
        kind === 'decision' && sourceReferences.some((reference) => allowed.has(reference)));
      return claim ? [{ proposalId: id, paths: claim.sourceReferences.filter((reference) => allowed.has(reference)), text: claim.text }] : [];
    }).slice(0, 5);
  }

  authorizeProvider(work: RefreshProviderWork, manifest: unknown) {
    const { consent, commit } = this.#providerState(work.projectId, work.jobId, work.attemptId);
    if (work.consentVersion !== consent.version || work.model !== consent.model || work.commit !== commit) throw new Error('Provider work is stale');
    const update = this.#db.prepare('UPDATE refresh_attempts SET manifest=? WHERE runner_id=? AND manifest IS NULL')
      .run(JSON.stringify(manifest), work.attemptId);
    if (update.changes !== 1) throw new Error('Refresh attempt input was already authorized');
  }

  skipProviderBatch(work: RefreshProviderWork, manifestRaw: unknown) {
    const { job } = this.#providerState(work.projectId, work.jobId, work.attemptId);
    const manifest = parseRefreshManifest(manifestRaw);
    const batchPaths = manifest.batchPaths ?? [];
    if (manifest.commit !== work.commit || manifest.sources.length || manifest.deferredPaths?.length || !batchPaths.length ||
        batchPaths.some((path) => !manifest.omittedPaths?.includes(path))) {
      throw new Error('Provider omission receipt does not match an empty bounded source batch');
    }
    this.#db.transaction(() => {
      const update = this.#db.prepare(`UPDATE refresh_attempts SET manifest=?,input_bytes=0,output_bytes=0
        WHERE runner_id=? AND status='running' AND manifest IS NULL`).run(JSON.stringify(manifest), work.attemptId);
      if (update.changes !== 1) throw new Error('Provider omission receipt could not be persisted');
      const snapshot = JSON.parse(job.snapshot ?? 'null') as GitSnapshot;
      const reviewReason = (job.error ?? '').replace('Evidence coverage is partial.', '').trim() || null;
      const note = 'The selected batch contained no eligible provider excerpts. Its paths were recorded as uncovered and later batches may proceed.';
      if (reviewReason) {
        this.#markReview(job, reviewReason, snapshot);
        this.#finishAttempt(job, 'review-required', reviewReason);
      } else if (snapshot.coverage === 'complete' && !job.source_scope) {
        this.#publish(job, snapshot, 'Complete pinned Git inventory; selected provider batch had no eligible excerpts');
        this.#finishAttempt(job, 'completed', note);
      } else {
        this.#db.prepare("UPDATE refresh_jobs SET status='completed',snapshot=?,error=? WHERE id=?")
          .run(JSON.stringify({ ...snapshot, sections: [] }), note, job.id);
        this.#finishAttempt(job, 'completed', note);
      }
    }).immediate();
  }

  recordProviderSpawn(work: RefreshProviderWork) {
    this.#providerState(work.projectId, work.jobId, work.attemptId);
    const update = this.#db.prepare(`UPDATE refresh_attempts SET provider_started_at=?
      WHERE runner_id=? AND runner_active=1 AND status='running' AND manifest IS NOT NULL AND provider_started_at IS NULL`)
      .run(new Date().toISOString(), work.attemptId);
    if (update.changes !== 1) throw new Error('Provider spawn audit could not be recorded');
  }

  async completeProvider(work: RefreshProviderWork, raw: unknown, inputBytes: number, outputBytes: number) {
    const initial = this.#providerState(work.projectId, work.jobId, work.attemptId);
    if (await pinPrimary(initial.settings.git_root, initial.job.branch) !== work.commit) throw new Error('Primary ref moved during provider refresh');
    this.#db.transaction(() => {
      const { job, attempt, consent, commit } = this.#providerState(work.projectId, work.jobId, work.attemptId);
      if (consent.version !== work.consentVersion || !attempt.manifest || work.commit !== commit) throw new Error('Provider attempt is stale');
      const manifest = parseRefreshManifest(JSON.parse(attempt.manifest) as unknown);
      const currentDocuments = this.#documents(work.projectId);
      const proposal = validateRefreshProposal(raw, manifest, this.#redact, currentDocuments.map(({ documentKey, parentId }) => ({ documentKey, parentId })));
      const indexed = new Map((manifest.existingDocuments ?? []).map(({ documentKey, revisionHash }) => [documentKey, revisionHash]));
      const currentByKey = new Map(currentDocuments.map((document) => [document.documentKey, document]));
      for (const section of proposal.sections) {
        if (currentByKey.has(section.documentKey!) && !indexed.has(section.documentKey!)) {
          throw new Error('Refresh proposal attempted to update a document outside its bounded review index');
        }
        if (section.parentKey && currentByKey.has(section.parentKey) && !indexed.has(section.parentKey)) {
          throw new Error('Refresh proposal refers to a parent outside its bounded review index');
        }
      }
      const sectionsWithPrevious = proposal.sections.map((section) => {
        const previous = currentByKey.get(section.documentKey!);
        if (!previous) return section;
        const nextPaths = new Set(section.citations.map(({ path }) => path));
        return { ...section, previous: {
          title: previous.title, markdown: previous.markdown, sourcePaths: previous.sourcePaths,
          citations: previous.citations ?? [previous.citation],
          omittedSourcePaths: previous.sourcePaths.filter((path) => !nextPaths.has(path)),
        } };
      });
      this.#db.prepare('UPDATE refresh_jobs SET provider_proposal=? WHERE id=?').run(JSON.stringify({ ...proposal, sections: sectionsWithPrevious }), job.id);
      this.#db.prepare('UPDATE refresh_attempts SET input_bytes=?,output_bytes=? WHERE runner_id=?')
        .run(inputBytes, outputBytes, work.attemptId);
      const reason = [job.error, 'Provider documentation and semantic observations are proposed-unverified and require explicit review.']
        .filter(Boolean).join(' ');
      this.#markReview(job, reason);
      this.#finishAttempt(job, 'review-required', reason);
    }).immediate();
  }

  failProvider(jobId: string, attemptId: string, message: string, uncertain = false) {
    this.#db.transaction(() => {
      const job = this.#db.prepare(`SELECT j.* FROM refresh_jobs j JOIN refresh_attempts a ON a.job_id=j.id AND a.ordinal=j.attempts
        WHERE j.id=? AND j.status='running' AND a.runner_id=? AND a.status='running'`).get(jobId, attemptId) as Job | undefined;
      if (!job) return;
      const fixedMessages = new Set([
        'Provider refresh stopped without a valid proposal. Inspect the attempt before retry.',
        'Provider refresh could not prepare or authorize its bounded evidence.',
        'Core is shutting down',
        'Could not establish executor runner identity before provider invocation',
        'Could not persist executor ownership before provider invocation',
        'Executor runner exited before recording an outcome',
        'Core stopped before the provider outcome was confirmed. Inspect and retry explicitly.',
      ]);
      const safeMessage = fixedMessages.has(message) || /^Provider refresh stopped: (?:Codex executor exited unsuccessfully \(\d+\)|Codex executor timed out|Codex executor event stream exceeded its byte limit|Codex returned malformed structured output|Refresh output cites evidence outside the supplied pinned Git ranges|Refresh output cites an out-of-scope historical proposal or source|Refresh output contains duplicate document keys|Refresh output refers to an unknown parent document key|Refresh output contains a cyclic document hierarchy)\. Inspect the attempt before retry\.$/u.test(message)
        ? message : null;
      const reason = uncertain ? safeMessage ?? 'Provider outcome was uncertain or invalid. Inspect the attempt before retrying explicitly.'
        : 'Provider refresh stopped before invocation. Check the configured model, evidence bounds and executor sandbox before retrying.';
      this.#finishAttempt(job, uncertain ? 'review-required' : 'failed', reason);
      if (uncertain) this.#markReview(job, reason);
      else this.#db.prepare("UPDATE refresh_jobs SET status='failed',error=? WHERE id=?").run(reason, jobId);
    }).immediate();
  }

  #decisionReview(projectId: string, previous: GitSnapshot | null, snapshot: GitSnapshot): string | null {
    if (!previous || snapshot.mode !== 'incremental') return null;
    const next = new Map(snapshot.sections.map(({ citation }) => [citation.path, citation.blob]));
    const changed = previous.sections.flatMap(({ citation }) => next.get(citation.path) === citation.blob ? [] : [citation.path]);
    if (!changed.length) return null;
    // A changed citation is a reason to review its decision. It is not proof the decision is obsolete.
    const matches = this.#db.prepare(`
      WITH recent AS (
        SELECT id,payload,checkpoint_id,task_id,project_id FROM extraction_proposals WHERE project_id=?
        ORDER BY created_at DESC,id LIMIT 100
      )
      SELECT DISTINCT recent.id FROM recent, json_each(recent.payload,'$.claims') AS claim,
        json_each(claim.value,'$.sourceReferences') AS ref
      WHERE json_extract(claim.value,'$.kind')='decision'
        AND ref.value IN (SELECT value FROM json_each(?))
        AND EXISTS (
          SELECT 1 FROM checkpoints AS c, json_each(c.sources) AS source
          WHERE c.id=recent.checkpoint_id AND c.project_id=recent.project_id AND c.task_id=recent.task_id
            AND json_extract(source.value,'$.kind')='file'
            AND json_extract(source.value,'$.reference')=ref.value
        )
      ORDER BY recent.id LIMIT 5
    `).all(projectId, JSON.stringify(changed)) as Array<{ id: string }>;
    if (!matches.length) return null;
    return `Pinned source changed or disappeared for cited historical decision proposals (${matches.map(({ id }) => id).join(', ')}). Review their applicability before publishing.`;
  }

  #finishAttempt(job: Job, status: 'completed' | 'failed' | 'review-required', error: string | null) {
    const update = this.#db.prepare(`UPDATE refresh_attempts SET status=?,finished_at=?,error=?
      WHERE job_id=? AND ordinal=? AND status='running'`).run(status, new Date().toISOString(), error, job.id, job.attempts);
    if (update.changes !== 1) throw new Error('Refresh attempt is no longer active');
  }

  #assertCurrent(job: Job, status: Job['status']) {
    const current = this.#job(job.project_id, job.id);
    const settings = this.#settings(job.project_id);
    if (current?.status !== status || current.attempts !== job.attempts ||
        settings?.revision !== job.revision || settings.verified_job !== job.base_job) {
      throw new Error('Refresh attempt or knowledge base is stale. Request a new refresh.');
    }
  }

  #inventory(projectId: string): KnowledgeSection[] {
    const rows = this.#db.prepare('SELECT path,category,markdown,citation FROM knowledge_inventory WHERE project_id=? ORDER BY path')
      .all(projectId) as Array<{ path: string; category: KnowledgeSection['category']; markdown: string; citation: string }>;
    return rows.map(({ citation, ...section }) => ({ ...section, id: `section_${createHash('sha256').update(section.path).digest('hex').slice(0, 24)}`,
      citation: JSON.parse(citation) as KnowledgeSection['citation'], verification: 'git-tree' }));
  }

  #documents(projectId: string): KnowledgeDocument[] {
    const rows = this.#db.prepare(`SELECT id,document_key,title,parent_id,source_paths,category,markdown,citation,review_evidence
      FROM knowledge_sections WHERE project_id=? ORDER BY coalesce(parent_id,''),category,title,id`)
      .all(projectId) as Array<{ id: string; document_key: string | null; title: string | null; parent_id: string | null; source_paths: string | null;
        category: KnowledgeDocument['category']; markdown: string; citation: string; review_evidence: string | null }>;
    return rows.map((row) => {
      const citation = JSON.parse(row.citation) as KnowledgeDocument['citation'];
      const review = row.review_evidence ? JSON.parse(row.review_evidence) as { citations?: KnowledgeDocument['citations'] } : null;
      let sourcePaths: string[] = [];
      try { sourcePaths = row.source_paths ? JSON.parse(row.source_paths) as string[] : []; } catch { sourcePaths = []; }
      if (!sourcePaths.length) sourcePaths = [...new Set((review?.citations ?? [citation]).map(({ path }) => path))];
      return {
        id: row.id, documentKey: row.document_key ?? row.id, parentId: row.parent_id,
        title: row.title ?? /^#{1,6}\s+(.+)$/mu.exec(row.markdown)?.[1]?.trim() ?? row.id,
        category: row.category, markdown: row.markdown, citation,
        ...(review?.citations ? { citations: review.citations } : {}), sourcePaths,
        verification: review ? 'human-review' : 'unknown',
      };
    });
  }

  #storedRefreshJobs(projectId: string, limit = 20): { jobs: StoredRefreshActivity[]; total: number } {
    const total = Number((this.#db.prepare('SELECT count(*) AS count FROM refresh_jobs WHERE project_id=?').get(projectId) as {count: number}).count);
    const rows = this.#db.prepare(`SELECT id,status,commit_id,error,created_at,provider_consent,source_scope,snapshot
      FROM refresh_jobs WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(projectId, limit) as Array<{
        id: string; status: string; commit_id: string | null; error: string | null; created_at: string;
        provider_consent: string | null; source_scope: string | null; snapshot: string | null;
      }>;
    return {
      total,
      jobs: rows.map((row) => {
        const snapshot = row.snapshot ? JSON.parse(row.snapshot) as { mode?: string; coverage?: 'complete' | 'partial'; notes?: string[] } : null;
        const attempts = this.#db.prepare(`SELECT ordinal,status,started_at,finished_at,error FROM refresh_attempts
          WHERE job_id=? ORDER BY ordinal`).all(row.id) as Array<{
            ordinal: number; status: string; started_at: string; finished_at: string | null; error: string | null;
          }>;
        return {
          id: row.id, status: row.status, commitId: row.commit_id, error: row.error, createdAt: row.created_at,
          mode: row.provider_consent ? 'provider' as const : 'local' as const,
          sourceScope: row.source_scope ? JSON.parse(row.source_scope) as string[] : null,
          evidence: snapshot?.coverage && snapshot.mode ? { mode: snapshot.mode, coverage: snapshot.coverage, notes: snapshot.notes ?? [] } : null,
          attempts: attempts.map((attempt) => ({ ordinal: attempt.ordinal, status: attempt.status,
            startedAt: attempt.started_at, finishedAt: attempt.finished_at, error: attempt.error })),
        };
      }),
    };
  }

  #coverage(projectId: string) {
    const inventory = this.#inventory(projectId);
    const inventoryFiles = inventory.length;
    const inventoryBlobs = new Map(inventory.map(({ citation }) => [citation.path, citation.blob]));
    const documents = this.#documents(projectId);
    const settings = this.#settings(projectId);
    const verifiedJob = settings?.verified_job ? this.#job(projectId, settings.verified_job) : undefined;
    const verifiedSnapshot = verifiedJob?.snapshot ? JSON.parse(verifiedJob.snapshot) as GitSnapshot : null;
    const latest = this.#db.prepare(`SELECT j.snapshot,j.provider_consent,j.source_scope,a.manifest,a.input_bytes FROM refresh_jobs j
      LEFT JOIN refresh_attempts a ON a.job_id=j.id AND a.ordinal=j.attempts
      WHERE j.project_id=? AND j.provider_consent IS NOT NULL ORDER BY j.created_at DESC,j.rowid DESC LIMIT 1`).get(projectId) as {
        snapshot: string | null; provider_consent: string | null; source_scope: string | null; manifest: string | null; input_bytes: number | null;
      } | undefined;
    const manifest = latest?.manifest ? (() => { try { return parseRefreshManifest(JSON.parse(latest.manifest!) as unknown); } catch { return null; } })() : null;
    const suppliedFiles = manifest?.sources.length ?? 0;
    const batchFiles = manifest?.batchPaths?.length ?? suppliedFiles;
    const omissions = manifest
      ? [...manifest.omissions,
        ...(manifest.omittedPaths?.length ? [`Not supplied in this batch: ${manifest.omittedPaths.join(', ')}.`] : []),
        ...(manifest.deferredPaths?.length ? [`Eligible paths deferred to later batches: ${manifest.deferredPaths.join(', ')}.`] : [])]
      : [];
    const nonBatchOmissions = omissions.filter((note) => !/outside this batch|other groups are outside/iu.test(note));
    const sourceCitations = documents.flatMap(({ citation, citations }) => citations?.length ? citations : [citation]);
    const citedFiles = new Set(sourceCitations.filter(({ path, blob }) => inventoryBlobs.get(path) === blob).map(({ path }) => path)).size;
    const openProposals = this.#db.prepare(`SELECT j.provider_proposal FROM refresh_jobs j JOIN knowledge_reviews r ON r.id=j.id
      WHERE j.project_id=? AND j.status='review-required' AND r.resolution IS NULL AND j.provider_proposal IS NOT NULL`).all(projectId) as Array<{ provider_proposal: string }>;
    const proposedDocuments = openProposals.reduce((count, { provider_proposal }) =>
      count + (JSON.parse(provider_proposal) as RefreshProposal).sections.length, 0);
    const humanAcceptedDocuments = documents.filter(({ verification }) => verification === 'human-review').length;
    const sourceValidatedDocuments = documents.filter(({ citation, citations }) => {
      const sources = citations?.length ? citations : [citation];
      return sources.length > 0 && sources.every(({ path, blob }) => inventoryBlobs.get(path) === blob);
    }).length;
    const verificationStatus = !documents.length && !proposedDocuments ? 'none'
      : proposedDocuments || humanAcceptedDocuments < documents.length || sourceValidatedDocuments < documents.length ? 'partial' : 'complete';
    const providerPartial = Boolean(latest && (!manifest || latest.source_scope || suppliedFiles < batchFiles || batchFiles < inventoryFiles ||
      manifest.omittedPaths?.length || nonBatchOmissions.length));
    const providerNotes = latest ? [...omissions, 'Provider input coverage describes the latest bounded batch, not cumulative repository understanding.'] : [];
    return {
      inventory: { status: !settings?.verified_commit ? 'unknown'
        : settings.verified_branch === settings.branch ? 'complete' : 'partial',
        eligibleFiles: inventoryFiles, totalFiles: inventoryFiles, observations: inventoryFiles,
        omissions: [...(verifiedSnapshot?.notes ?? []), ...(settings?.verified_commit && settings.verified_branch !== settings.branch
          ? ['Inventory reflects the last verified branch, not the currently configured branch.'] : [])] },
      providerInput: { status: !latest ? 'none' : providerPartial ? 'partial' : 'complete',
        sourceFiles: suppliedFiles, inputBytes: latest?.input_bytes ?? manifest?.inputBytes ?? 0, omissions: providerNotes },
      documentation: { status: documents.length ? 'partial' : 'none', acceptedDocuments: documents.length,
        citedFiles, totalEligibleFiles: inventoryFiles,
        omissions: ['Citation coverage reflects accepted documents with citations matching the current retained inventory; it does not measure semantic completeness.'] },
      verification: { status: verificationStatus,
        sourceValidatedDocuments,
        humanAcceptedDocuments,
        proposedDocuments },
    };
  }

  #publish(job: Job, snapshot: GitSnapshot, rationale: string) {
    if (snapshot.coverage !== 'complete' || snapshot.commit !== job.commit_id) throw new Error('Invalid refresh evidence for publication');
    if (snapshot.mode !== 'unchanged') {
      const next = new Map(snapshot.sections.map((section) => [section.id, section]));
      const change = this.#db.prepare('INSERT INTO knowledge_changes(job_id,section_id,previous_citation,next_citation,rationale) VALUES(?,?,?,?,?)');
      for (const old of this.#inventory(job.project_id)) {
        const replacement = next.get(old.id);
        if (replacement?.citation.blob === old.citation.blob && replacement.markdown === old.markdown) continue;
        change.run(job.id, old.id, JSON.stringify(old.citation), replacement ? JSON.stringify(replacement.citation) : null, rationale);
      }
      this.#db.prepare('DELETE FROM knowledge_inventory WHERE project_id=?').run(job.project_id);
      const insert = this.#db.prepare('INSERT INTO knowledge_inventory(project_id,path,blob,category,markdown,citation) VALUES(?,?,?,?,?,?)');
      for (const section of snapshot.sections) insert.run(job.project_id, section.citation.path, section.citation.blob, section.category, section.markdown, JSON.stringify(section.citation));
      this.#advanceUnchangedDocumentCitations(job.project_id, snapshot);
    }
    if (snapshot.mode !== 'unchanged' || job.provider_proposal) {
      this.#db.prepare('UPDATE knowledge_projects SET verified_branch=?,verified_commit=?,verified_job=? WHERE project_id=?')
        .run(job.branch, snapshot.commit, job.id, job.project_id);
    }
    this.#db.prepare("UPDATE refresh_jobs SET status='completed',snapshot=?,error=NULL WHERE id=?")
      .run(JSON.stringify({ ...snapshot, sections: [] }), job.id);
  }

  #advanceUnchangedDocumentCitations(projectId: string, snapshot: GitSnapshot) {
    const current = new Map(snapshot.sections.map(({ citation }) => [citation.path, citation.blob]));
    const rows = this.#db.prepare(`SELECT id,citation,review_evidence FROM knowledge_sections
      WHERE project_id=? AND review_evidence IS NOT NULL`).all(projectId) as Array<{ id: string; citation: string; review_evidence: string }>;
    for (const row of rows) {
      const evidence = JSON.parse(row.review_evidence) as { citations?: Array<KnowledgeDocument['citation'] & { startLine: number; endLine: number }> };
      if (!evidence.citations?.length || !evidence.citations.every(({ path, blob }) => current.get(path) === blob)) continue;
      const citations = evidence.citations.map((citation) => ({ ...citation, commit: snapshot.commit }));
      this.#db.prepare('UPDATE knowledge_sections SET citation=?,review_evidence=? WHERE project_id=? AND id=?')
        .run(JSON.stringify(citations[0]), JSON.stringify({ ...evidence, citations }), projectId, row.id);
    }
  }

  #publishReviewedSections(job: Job, proposal: RefreshProposal, reviewer: string, rationale: string) {
    const existing = new Map((this.#db.prepare('SELECT id,citation FROM knowledge_sections WHERE project_id=?')
      .all(job.project_id) as Array<{ id: string; citation: string }>).map((row) => [row.id, row]));
    const change = this.#db.prepare('INSERT INTO knowledge_changes(job_id,section_id,previous_citation,next_citation,rationale) VALUES(?,?,?,?,?)');
    const insert = this.#db.prepare(`INSERT INTO knowledge_sections(project_id,id,document_key,title,parent_id,source_paths,category,markdown,citation,review_evidence)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,id) DO UPDATE SET document_key=excluded.document_key,title=excluded.title,
      parent_id=excluded.parent_id,source_paths=excluded.source_paths,category=excluded.category,markdown=excluded.markdown,
      citation=excluded.citation,review_evidence=excluded.review_evidence`);
    for (const section of proposal.sections) {
      const key = section.documentKey ?? `topic-${createHash('sha256').update(JSON.stringify([section.category, section.title.toLowerCase()])).digest('hex').slice(0, 16)}`;
      const citations = section.citations.map((citation) => ({ ...citation, commit: job.commit_id! }));
      const old = existing.get(key);
      if (old) change.run(job.id, key, old.citation, JSON.stringify(citations[0]), rationale);
      insert.run(job.project_id, key, key, section.title, section.parentKey ?? null,
        JSON.stringify([...new Set(citations.map(({ path }) => path))]), section.category, `### ${section.title}\n\n${section.markdown}`,
        JSON.stringify(citations[0]), JSON.stringify({ method: 'human-review', reviewer, rationale, jobId: job.id, citations }));
    }
  }

  async resolve(raw: unknown, cancelled: () => boolean) {
    const { projectId, reviewId, resolution, rationale, reviewer } = resolveKnowledgeReview.parse(raw);
    const job = this.#job(projectId, reviewId);
    if (!job || job.status !== 'review-required') throw new Error('Review item not found in project scope');
    if (resolution === 'accept') {
      const settings = this.#settings(projectId);
      if (!settings || !job.commit_id || await pinPrimary(settings.git_root, job.branch) !== job.commit_id) {
        throw new Error('Pinned commit is no longer current. Request a new refresh.');
      }
    }
    if (cancelled()) throw new Error('Review cancelled before commit');
    return this.#db.transaction(() => {
      const result = this.#db.prepare('UPDATE knowledge_reviews SET resolution=?,rationale=?,reviewer=?,resolved_at=? WHERE id=? AND resolution IS NULL')
        .run(resolution, rationale, reviewer ?? null, new Date().toISOString(), reviewId);
      if (result.changes !== 1) throw new Error('Review item was already resolved');
      if (resolution === 'accept') {
        if (job.status === 'review-required' && !job.provider_proposal && JSON.parse(job.snapshot ?? 'null').coverage !== 'complete') {
          throw new Error('Partial local evidence cannot replace the verified repository snapshot');
        }
        if (job.provider_consent && (!job.provider_proposal || !reviewer)) {
          throw new Error('Provider acceptance requires a validated proposal and an identified reviewer');
        }
        if (job.provider_consent && job.provider_proposal) {
          const attempt = this.#db.prepare('SELECT manifest FROM refresh_attempts WHERE job_id=? AND manifest IS NOT NULL ORDER BY ordinal DESC LIMIT 1')
            .get(job.id) as { manifest: string } | undefined;
          if (!attempt) throw new Error('Provider review evidence is missing its authorized input manifest');
          const manifest = parseRefreshManifest(JSON.parse(attempt.manifest) as unknown);
          const indexed = new Map((manifest.existingDocuments ?? []).map(({ documentKey, revisionHash }) => [documentKey, revisionHash]));
          const current = new Map(this.#documents(projectId).map((document) => [document.documentKey, document]));
          for (const [key, expected] of indexed) {
            const document = current.get(key);
            const actual = document ? createHash('sha256').update(JSON.stringify([document.documentKey, document.parentId, document.title, document.category, document.markdown, document.citation, document.sourcePaths, document.citations ?? null])).digest('hex') : null;
            if (actual !== expected) throw new Error('Accepted documentation changed while this proposal was pending. Request a fresh refresh before accepting.');
          }
          const proposal = JSON.parse(job.provider_proposal) as RefreshProposal;
          for (const section of proposal.sections) {
            const document = current.get(section.documentKey!);
            if (document && !indexed.has(section.documentKey!)) throw new Error('This proposal would overwrite a document that was not included in its review base. Request a fresh refresh.');
          }
        }
        this.#assertCurrent(job, 'review-required');
        const snapshot = JSON.parse(job.snapshot ?? 'null') as GitSnapshot;
        if (snapshot.coverage === 'complete') this.#publish(job, snapshot, `Explicit review: ${rationale}`);
        if (job.provider_proposal && reviewer) {
          this.#publishReviewedSections(job, JSON.parse(job.provider_proposal) as RefreshProposal, reviewer, rationale);
        }
        if (job.provider_consent && job.provider_proposal && snapshot.coverage !== 'complete') {
          this.#db.prepare("UPDATE refresh_jobs SET status='completed',error=? WHERE id=?")
            .run('Provider batch was accepted; the partial or scoped inventory did not advance the whole-repository verified marker.', job.id);
        }
      } else {
        const snapshot = JSON.parse(job.snapshot ?? 'null') as GitSnapshot;
        this.#db.prepare('UPDATE refresh_jobs SET status=\'dismissed\',snapshot=? WHERE id=?').run(JSON.stringify({ ...snapshot, sections: [] }), job.id);
      }
      return this.inspectJob({ projectId, jobId: reviewId });
    }).immediate();
  }

  async inspect(raw: unknown) {
    const { projectId, sectionId } = knowledgeInspect.parse(raw);
    const settings = this.#settings(projectId);
    if (!settings) return null;
    const head = await pinPrimary(settings.git_root, settings.branch).catch(() => null);
    const current = this.#settings(projectId);
    const allDocuments = this.#documents(projectId);
    const sections = allDocuments.filter(({ verification }) => verification !== 'human-review');
    const reviewed = this.#db.prepare(`SELECT id,category,markdown,citation,review_evidence AS reviewEvidence
      FROM knowledge_sections WHERE project_id=? AND review_evidence IS NOT NULL ORDER BY category,id`)
      .all(projectId) as Array<{id: string; category: KnowledgeSection['category']; markdown: string; citation: string; reviewEvidence: string}>;
    const reviewedSections = reviewed.map((row) => {
      const citation = JSON.parse(row.citation) as KnowledgeSection['citation'];
      return { ...row, citation, reviewEvidence: JSON.parse(row.reviewEvidence) as unknown, verification: 'human-review',
        freshness: current?.revision !== settings.revision || head === null ? 'primary-ref-unchecked'
          : citation.commit === head ? 'at-observed-primary' : 'primary-ref-moved' };
    });
    return {
      projectId, branch: current?.branch, verifiedCommit: current?.verified_commit,
      observedCommit: current?.revision === settings.revision ? head : null,
      freshness: current?.revision === settings.revision && head && head === current.verified_commit &&
        current.verified_branch === current.branch ? 'current-at-ref-check' : 'stale-or-unknown',
      coverage: this.#coverage(projectId),
      inventory: { eligibleFiles: this.#inventory(projectId).length, totalFiles: this.#inventory(projectId).length, observations: this.#inventory(projectId).length },
      openReviewCount: Number((this.#db.prepare(`SELECT count(*) AS count FROM knowledge_reviews r JOIN refresh_jobs j ON j.id=r.id
        WHERE j.project_id=? AND r.resolution IS NULL`).get(projectId) as {count: number}).count),
      documents: [...new Set(sections.map(({ category }) => category))].map((id) => ({
        id, sectionCount: sections.filter(({ category }) => category === id).length,
      })),
      section: sectionId ? [...sections, ...reviewedSections].find((section) => section.id === sectionId) ?? null : null,
      reviewedSections: reviewedSections.map(({ id, category, citation, freshness }) => ({ id, category, citation, freshness,
        documentKey: allDocuments.find((document) => document.id === id)?.documentKey, parentId: allDocuments.find((document) => document.id === id)?.parentId,
        title: allDocuments.find((document) => document.id === id)?.title })),
      sections: sections.map(({ id, title, documentKey, parentId, category, citation }) => ({ id, title, documentKey, parentId, category, citation })),
      jobs: this.#db.prepare('SELECT id,status,commit_id,error FROM refresh_jobs WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 20').all(projectId),
      reviews: this.#db.prepare(`SELECT r.id,r.reason,r.resolution,r.rationale,r.reviewer,r.resolved_at AS resolvedAt,
        j.status,j.commit_id AS commitId,json_set(json_remove(j.snapshot,'$.sections'),'$.inventoryFiles',json_array_length(j.snapshot,'$.sections')) AS snapshot,j.provider_proposal AS providerProposal
        FROM knowledge_reviews r JOIN refresh_jobs j ON j.id=r.id
        WHERE j.project_id=? ORDER BY j.created_at DESC,j.rowid DESC LIMIT 20`).all(projectId),
    };
  }

  inspectStored(raw: unknown) {
    const { projectId, sectionId } = knowledgeInspect.parse(raw);
    if (!this.#db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new Error('Unknown project');
    const settings = this.#settings(projectId);
    const branchChanged = Boolean(settings?.verified_commit && settings.branch !== settings.verified_branch);
    const allDocuments = this.#documents(projectId);
    const sections = allDocuments.filter(({ verification }) => verification !== 'human-review').map((section) => ({ ...section,
      title: /^#{1,6}\s+(.+)$/mu.exec(section.markdown)?.[1]?.trim() ?? section.id,
      freshness: branchChanged ? 'primary-branch-changed'
        : settings?.verified_commit && section.citation.commit === settings.verified_commit ? 'primary-ref-unchecked' : 'citation-commit-mismatch',
    }));
    const reviewed = this.#db.prepare(`SELECT id,category,markdown,citation,review_evidence AS reviewEvidence
      FROM knowledge_sections WHERE project_id=? AND review_evidence IS NOT NULL ORDER BY category,id`)
      .all(projectId) as Array<{id: string; category: KnowledgeSection['category']; markdown: string; citation: string; reviewEvidence: string}>;
    const reviewedSections = reviewed.map((row) => {
      const citation = JSON.parse(row.citation) as KnowledgeSection['citation'];
      const reviewEvidence = JSON.parse(row.reviewEvidence) as { method: 'human-review'; reviewer: string; rationale: string; jobId: string;
        citations: Array<{path: string; blob: string; commit: string; startLine: number; endLine: number}> };
      const document = allDocuments.find((entry) => entry.id === row.id);
      return { ...row, documentKey: document?.documentKey, parentId: document?.parentId,
        title: document?.title ?? /^#{1,6}\s+(.+)$/mu.exec(row.markdown)?.[1]?.trim() ?? row.id,
        citation, citations: reviewEvidence.citations, reviewEvidence, verification: 'human-review',
        freshness: branchChanged ? 'primary-branch-changed'
          : settings?.verified_commit && citation.commit === settings.verified_commit ? 'primary-ref-unchecked' : 'citation-commit-mismatch' };
    });
    const refreshActivity = this.#storedRefreshJobs(projectId);
    const freshness = !settings?.verified_commit ? 'no-verified-refresh' : branchChanged ? 'primary-branch-changed' : 'primary-ref-unchecked';
    return {
      projectId, branch: settings?.branch ?? null, verifiedBranch: settings?.verified_branch ?? null,
      verifiedCommit: settings?.verified_commit ?? null, observedCommit: null, freshness,
      sectionCount: sections.length + reviewedSections.length,
      coverage: this.#coverage(projectId),
      inventory: { eligibleFiles: this.#inventory(projectId).length, totalFiles: this.#inventory(projectId).length, observations: this.#inventory(projectId).length },
      openReviewCount: Number((this.#db.prepare(`SELECT count(*) AS count FROM knowledge_reviews r JOIN refresh_jobs j ON j.id=r.id
        WHERE j.project_id=? AND r.resolution IS NULL`).get(projectId) as {count: number}).count),
      documents: [...new Set(sections.map(({ category }) => category))].map((id) => ({
        id, sectionCount: sections.filter(({ category }) => category === id).length,
      })),
      section: sectionId ? [...sections, ...reviewedSections].find((section) => section.id === sectionId) ?? null : null,
      reviewedSections: reviewedSections.map(({ id, title, documentKey, parentId, category, citation, freshness: sectionFreshness }) => ({ id, title, documentKey, parentId, category, citation, freshness: sectionFreshness })),
      sections: sections.map(({ id, title, documentKey, parentId, category, citation, freshness: sectionFreshness }) => ({ id, title, documentKey, parentId, category, citation, freshness: sectionFreshness })),
      jobs: refreshActivity.jobs, jobCount: refreshActivity.total, latestRefresh: refreshActivity.jobs[0] ?? null,
      reviews: this.#db.prepare(`SELECT r.id,r.reason,r.resolution,r.rationale,r.reviewer,r.resolved_at AS resolvedAt,
        j.status,j.commit_id AS commitId,json_set(json_remove(j.snapshot,'$.sections'),'$.inventoryFiles',json_array_length(j.snapshot,'$.sections')) AS snapshot,j.provider_proposal AS providerProposal
        FROM knowledge_reviews r JOIN refresh_jobs j ON j.id=r.id
        WHERE j.project_id=? ORDER BY j.created_at DESC,j.rowid DESC LIMIT 20`).all(projectId),
    };
  }

  summaryStored(raw: unknown) {
    const { projectId } = knowledgeInspect.parse(raw);
    if (!this.#db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new Error('Unknown project');
    const settings = this.#settings(projectId);
    const branchChanged = Boolean(settings?.verified_commit && settings.branch !== settings.verified_branch);
    const latest = this.#storedRefreshJobs(projectId, 1).jobs[0] ?? null;
    const sectionCount = Number((this.#db.prepare('SELECT count(*) AS count FROM knowledge_sections WHERE project_id=?').get(projectId) as {count: number}).count);
    const openReviewCount = Number((this.#db.prepare(`SELECT count(*) AS count FROM knowledge_reviews r JOIN refresh_jobs j ON j.id=r.id
      WHERE j.project_id=? AND r.resolution IS NULL`).get(projectId) as {count: number}).count);
    return {
      projectId, branch: settings?.branch ?? null, verifiedBranch: settings?.verified_branch ?? null,
      verifiedCommit: settings?.verified_commit ?? null,
      freshness: !settings?.verified_commit ? 'no-verified-refresh' : branchChanged ? 'primary-branch-changed' : 'primary-ref-unchecked',
      sectionCount, openReviewCount,
      coverage: this.#coverage(projectId),
      inventory: { eligibleFiles: this.#inventory(projectId).length, totalFiles: this.#inventory(projectId).length, observations: this.#inventory(projectId).length },
      latestRefresh: latest,
    };
  }

  searchStored(raw: unknown) {
    return searchKnowledge(this.#db, raw, undefined);
  }

  async search(raw: unknown) {
    const input = knowledgeSearch.parse(raw);
    const settings = this.#settings(input.projectId);
    const head = settings ? await pinPrimary(settings.git_root, settings.branch).catch(() => null) : null;
    const current = this.#settings(input.projectId);
    return searchKnowledge(this.#db, input, current?.revision === settings?.revision ? head : null);
  }
}
