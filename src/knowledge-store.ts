import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { configurePrimary, projectScope, refreshScope, inspectRefresh, knowledgeInspect, knowledgeSearch, resolveKnowledgeReview } from './knowledge-contracts.ts';
import type { GitSnapshot, KnowledgeSection } from './knowledge-contracts.ts';
import { analyzeGit, pinPrimary } from './knowledge-git.ts';
import { searchKnowledge } from './knowledge-search.ts';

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
};

export class KnowledgeStore {
  readonly #db: Database.Database;

  constructor(db: Database.Database) { this.#db = db; }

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

  async enqueue(raw: unknown, cancelled: () => boolean) {
    const { projectId } = projectScope.parse(raw);
    const settings = this.#settings(projectId);
    if (!settings) throw new Error('Configure a primary branch before requesting refresh');
    let commit: string | null = null;
    try { commit = await pinPrimary(settings.git_root, settings.branch); } catch { /* Persist the blocked scope for inspection. */ }
    if (cancelled()) throw new Error('Refresh request cancelled before queue commit');
    return this.#db.transaction(() => {
      const current = this.#settings(projectId);
      if (!current || current.revision !== settings.revision) throw new Error('Primary branch configuration changed. Request refresh again.');
      const pending = this.#db.prepare(`SELECT id FROM refresh_jobs WHERE project_id=? AND revision=? AND commit_id IS ?
        AND status IN ('queued','running')`).get(projectId, current.revision, commit) as {id: string} | undefined;
      if (pending) return this.inspectJob({ projectId, jobId: pending.id });
      this.#checkQueue();
      const jobId = `refresh_${randomUUID()}`;
      this.#db.prepare(`INSERT INTO refresh_jobs(id,project_id,branch,revision,commit_id,status,error,created_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(jobId, projectId, current.branch, current.revision, commit, commit ? 'queued' : 'failed',
        commit ? null : 'Cannot resolve the configured local branch to a commit. Check the registered workspace and branch, then retry.', new Date().toISOString());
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
    const { sections, ...evidence } = snapshot ? JSON.parse(snapshot) as GitSnapshot : { sections: [] };
    const { count: changeCount } = this.#db.prepare('SELECT count(*) AS count FROM knowledge_changes WHERE job_id=?')
      .get(jobId) as {count: number};
    return {
      jobId: job.id, projectId: job.project_id, branch: job.branch, pinnedCommit: job.commit_id,
      status: job.status, attemptCount: job.attempts, error: job.error, evidence: snapshot ? evidence : null,
      changes: this.#db.prepare('SELECT * FROM knowledge_changes WHERE job_id=? ORDER BY section_id LIMIT 20 OFFSET ?').all(jobId, offset),
      attempts: this.#db.prepare('SELECT ordinal,status,started_at,finished_at,error FROM refresh_attempts WHERE job_id=? ORDER BY ordinal').all(jobId),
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
    if (job.status !== 'failed' || job.attempts >= 3) throw new Error('Only failed jobs below the retry limit can be retried');
    const commit = job.commit_id ?? await pinPrimary(settings.git_root, job.branch);
    if (cancelled()) throw new Error('Retry cancelled before queue commit');
    return this.#db.transaction(() => {
      if (this.#settings(projectId)?.revision !== job.revision) throw new Error('Primary branch configuration changed');
      this.#checkQueue();
      const result = this.#db.prepare(`UPDATE refresh_jobs SET status='queued',commit_id=?,error=NULL
        WHERE id=? AND status='failed' AND attempts=?`).run(commit, jobId, job.attempts);
      if (result.changes !== 1) throw new Error('Refresh job changed during retry');
      return this.inspectJob({ projectId, jobId });
    }).immediate();
  }

  queued(): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM refresh_jobs WHERE status='queued' LIMIT 1").get());
  }

  recover() {
    const error = 'Core interrupted local Git analysis. Retry explicitly.';
    this.#db.transaction(() => {
      this.#db.prepare("UPDATE refresh_attempts SET status='failed', finished_at=?, error=? WHERE status='running'")
        .run(new Date().toISOString(), error);
      this.#db.prepare("UPDATE refresh_jobs SET status='failed', error=? WHERE status='running'").run(error);
    }).immediate();
  }

  async runNext(): Promise<boolean> {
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
        ? { base: null, commit: settings.verified_commit, mode: 'initial', coverage: 'complete', notes: acceptedNotes, sections: this.#sections(job.project_id) }
        : null;
      const snapshot = await analyzeGit(settings.git_root, job.commit_id, previous);
      const ref = await pinPrimary(settings.git_root, job.branch).catch(() => null);
      this.#db.transaction(() => {
        this.#assertCurrent(job, 'running');
        const reason = ref !== job.commit_id ? 'Primary ref moved or became unavailable during analysis.'
          : snapshot.coverage === 'partial' ? 'Evidence coverage is partial.'
          : snapshot.mode === 'fallback' || settings.verified_commit && settings.verified_branch !== job.branch
            ? 'Previous evidence could not be carried forward by ancestry on the configured branch.'
            : this.#decisionReview(job.project_id, previous, snapshot);
        if (reason) {
          this.#db.prepare("UPDATE refresh_jobs SET status='review-required',snapshot=?,error=? WHERE id=?").run(JSON.stringify(snapshot), reason, job.id);
          this.#db.prepare('INSERT INTO knowledge_reviews(id,reason) VALUES(?,?)').run(job.id, reason);
        } else this.#publish(job, snapshot, 'Ancestry and pinned Git tree evidence');
        this.#finishAttempt(job, reason ? 'review-required' : 'completed', reason);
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

  #sections(projectId: string): KnowledgeSection[] {
    const rows = this.#db.prepare('SELECT id,category,markdown,citation FROM knowledge_sections WHERE project_id=? ORDER BY category,id')
      .all(projectId) as Array<Omit<KnowledgeSection, 'citation' | 'verification'> & {citation: string}>;
    return rows.map(({ citation, ...section }) => ({ ...section, citation: JSON.parse(citation) as KnowledgeSection['citation'], verification: 'git-tree' }));
  }

  #publish(job: Job, snapshot: GitSnapshot, rationale: string) {
    if (snapshot.coverage !== 'complete' || snapshot.commit !== job.commit_id) throw new Error('Invalid refresh evidence for publication');
    if (snapshot.mode !== 'unchanged') {
      const next = new Map(snapshot.sections.map((section) => [section.id, section]));
      const change = this.#db.prepare('INSERT INTO knowledge_changes(job_id,section_id,previous_citation,next_citation,rationale) VALUES(?,?,?,?,?)');
      for (const old of this.#sections(job.project_id)) {
        const replacement = next.get(old.id);
        if (replacement?.citation.blob === old.citation.blob && replacement.markdown === old.markdown) continue;
        change.run(job.id, old.id, JSON.stringify(old.citation), replacement ? JSON.stringify(replacement.citation) : null, rationale);
      }
      this.#db.prepare('DELETE FROM knowledge_sections WHERE project_id=?').run(job.project_id);
      const insert = this.#db.prepare('INSERT INTO knowledge_sections(project_id,id,category,markdown,citation) VALUES(?,?,?,?,?)');
      for (const section of snapshot.sections) insert.run(job.project_id, section.id, section.category, section.markdown, JSON.stringify(section.citation));
      this.#db.prepare('UPDATE knowledge_projects SET verified_branch=?,verified_commit=?,verified_job=? WHERE project_id=?')
        .run(job.branch, snapshot.commit, job.id, job.project_id);
    }
    this.#db.prepare("UPDATE refresh_jobs SET status='completed',snapshot=?,error=NULL WHERE id=?")
      .run(JSON.stringify({ ...snapshot, sections: [] }), job.id);
  }

  async resolve(raw: unknown, cancelled: () => boolean) {
    const { projectId, reviewId, resolution, rationale } = resolveKnowledgeReview.parse(raw);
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
      const result = this.#db.prepare('UPDATE knowledge_reviews SET resolution=?,rationale=?,resolved_at=? WHERE id=? AND resolution IS NULL')
        .run(resolution, rationale, new Date().toISOString(), reviewId);
      if (result.changes !== 1) throw new Error('Review item was already resolved');
      if (resolution === 'accept') {
        this.#assertCurrent(job, 'review-required');
        const snapshot = JSON.parse(job.snapshot ?? 'null') as GitSnapshot;
        this.#publish(job, snapshot, `Explicit review: ${rationale}`);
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
    const sections = this.#sections(projectId);
    return {
      projectId, branch: current?.branch, verifiedCommit: current?.verified_commit,
      observedCommit: current?.revision === settings.revision ? head : null,
      freshness: current?.revision === settings.revision && head && head === current.verified_commit &&
        current.verified_branch === current.branch ? 'current-at-ref-check' : 'stale-or-unknown',
      documents: [...new Set(sections.map(({ category }) => category))].map((id) => ({
        id, sectionCount: sections.filter(({ category }) => category === id).length,
      })),
      section: sectionId ? sections.find((section) => section.id === sectionId) ?? null : null,
      sections: sections.map(({ id, category, citation }) => ({ id, category, citation })),
      jobs: this.#db.prepare('SELECT id,status,commit_id,error FROM refresh_jobs WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 20').all(projectId),
      reviews: this.#db.prepare(`SELECT r.* FROM knowledge_reviews r JOIN refresh_jobs j ON j.id=r.id
        WHERE j.project_id=? ORDER BY j.created_at DESC,j.rowid DESC LIMIT 20`).all(projectId),
    };
  }

  async search(raw: unknown) {
    const input = knowledgeSearch.parse(raw);
    const settings = this.#settings(input.projectId);
    const head = settings ? await pinPrimary(settings.git_root, settings.branch).catch(() => null) : null;
    const current = this.#settings(input.projectId);
    return searchKnowledge(this.#db, input, current?.revision === settings?.revision ? head : null);
  }
}
