import type Database from 'better-sqlite3';
import { knowledgeSearch, type GitCitation, type KnowledgeSection } from './knowledge-contracts.ts';

const MAX_RESULTS = 8;
const MAX_CONTEXT_BYTES = 12_000;
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'at', 'be', 'can', 'do', 'does', 'for', 'from', 'how',
  'find', 'i', 'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to',
  'what', 'when', 'where', 'which', 'with',
]);

// Generated source labels and navigation words are too broad to identify a section.
const SECTION_STOP_WORDS = new Set([
  'cited', 'commit', 'committed', 'declared', 'file', 'files', 'git', 'lexical',
  'line', 'lines', 'observation', 'observations', 'observed', 'source', 'sources', 'tracked',
]);

type Primary = { branch: string; verified_branch: string | null; verified_commit: string | null };
type SectionRow = {
  id: string; category: KnowledgeSection['category']; markdown: string; citation: string; review_evidence: string | null; lexical: number;
};
type InventoryRow = { path: string; category: KnowledgeSection['category']; markdown: string; citation: string; lexical: number };
type CheckpointRow = {
  id: string; summary: string; details: string; coverage: string; sources: string;
  created_at: string; lexical: number; details_truncated: number;
};

function matchInventory(db: Database.Database, query: string, projectId: string, currentCommit: string | null | undefined): InventoryRow[] {
  if (!query || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_inventory_fts'").get()) return [];
  return db.prepare(`SELECT i.path,i.category,i.markdown,i.citation,bm25(knowledge_inventory_fts) AS lexical
    FROM knowledge_inventory_fts JOIN knowledge_inventory i
      ON i.project_id=knowledge_inventory_fts.project_id AND i.path=knowledge_inventory_fts.path
    WHERE knowledge_inventory_fts MATCH ? AND i.project_id=?
    ORDER BY CASE WHEN json_extract(i.citation,'$.commit')=? THEN 0 ELSE 1 END,lexical,i.path LIMIT 24`)
    .all(query, projectId, currentCommit ?? '') as InventoryRow[];
}

function freshnessFor(primary: Primary | undefined, currentCommit: string | null | undefined) {
  if (!primary?.verified_commit) return 'no-verified-refresh';
  if (primary.branch !== primary.verified_branch) return 'primary-branch-changed';
  if (currentCommit === undefined) return 'primary-ref-unchecked';
  if (currentCommit === null) return 'primary-ref-unavailable';
  return primary.verified_commit === currentCommit ? 'at-observed-primary' : 'primary-ref-moved';
}

function queryTerms(query: string): string[] {
  const normalized = query.normalize('NFC');
  const expanded = normalized.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2');
  const tokens = (normalized + ' ' + expanded).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(tokens.filter((term) => term.length > 1 && !STOP_WORDS.has(term)))].slice(0, 24);
}

export function searchKnowledge(db: Database.Database, raw: unknown, currentPrimaryCommit?: string | null) {
  const input = knowledgeSearch.parse(raw);
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(input.projectId)) throw new Error('Unknown project');
    if (input.taskId && !db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND id=?').get(input.projectId, input.taskId)) {
      throw new Error('Unknown task in project scope');
    }

    const primary = db.prepare('SELECT branch, verified_branch, verified_commit FROM knowledge_projects WHERE project_id=?')
      .get(input.projectId) as Primary | undefined;
    const freshness = freshnessFor(primary, currentPrimaryCommit);
    const terms = queryTerms(input.query);
    const sectionMatch = terms.filter((term) => !SECTION_STOP_WORDS.has(term)).map((term) => `"${term}"`).join(' OR ');
    const sectionRows = sectionMatch ? db.prepare(`
      SELECT s.id, s.category, s.markdown, s.citation, s.review_evidence, bm25(knowledge_fts) AS lexical
      FROM knowledge_fts JOIN knowledge_sections s
        ON s.project_id=knowledge_fts.project_id AND s.id=knowledge_fts.section_id
      WHERE knowledge_fts MATCH ? AND s.project_id=?
      ORDER BY CASE WHEN json_extract(s.citation,'$.commit')=? THEN 0 ELSE 1 END, lexical, s.id LIMIT 24
    `).all(sectionMatch, input.projectId, currentPrimaryCommit ?? '') as SectionRow[] : [];
    const inventoryRows = matchInventory(db, sectionMatch, input.projectId, currentPrimaryCommit);

    const match = terms.map((term) => `"${term}"`).join(' OR ');
    const checkpointRows = match && input.taskId ? db.prepare(`
      SELECT c.id, c.summary, substr(c.details, 1, 1400) AS details, c.coverage, c.sources, c.created_at,
        length(c.details) > 1400 AS details_truncated,
        bm25(knowledge_task_fts, 0, 2, 1) AS lexical
      FROM knowledge_task_fts JOIN checkpoints c ON c.id=knowledge_task_fts.checkpoint_id
      WHERE knowledge_task_fts MATCH ? AND c.project_id=? AND c.task_id=? AND c.status='saved'
      ORDER BY lexical, c.created_at DESC, c.id LIMIT 24
    `).all(match, input.projectId, input.taskId) as CheckpointRow[] : [];

    const ranked = [
      ...sectionRows.map(({ lexical, review_evidence, ...row }) => {
        const citation = JSON.parse(row.citation) as GitCitation;
        const reviewEvidence = review_evidence ? JSON.parse(review_evidence) as {
          method?: string; reviewer?: string; rationale?: string; jobId?: string;
          citations?: Array<GitCitation & { startLine: number; endLine: number }>;
        } : null;
        return { lexical, item: {
          kind: 'project-section' as const, ...row, documentId: row.category, citation, verification: review_evidence ? 'human-review' as const : 'git-tree' as const,
          citations: reviewEvidence?.citations ?? null,
          reviewEvidence,
          freshness: review_evidence
            ? currentPrimaryCommit === null || currentPrimaryCommit === undefined ? 'primary-ref-unchecked'
              : citation.commit === currentPrimaryCommit ? 'at-observed-primary' : 'primary-ref-moved'
            : citation.commit === currentPrimaryCommit && primary?.verified_commit === currentPrimaryCommit
              ? freshness
              : citation.commit === primary?.verified_commit ? freshness : 'citation-commit-mismatch',
        } };
      }),
      ...inventoryRows.map(({ lexical, ...row }) => ({ lexical, item: {
        kind: 'source-observation' as const, id: `inventory_${row.path}`, path: row.path, category: row.category,
        markdown: row.markdown, citation: JSON.parse(row.citation) as GitCitation,
        verification: 'deterministic-source-observation' as const, freshness: freshness,
      } })),
      ...checkpointRows.map((row) => {
        const sources = JSON.parse(row.sources) as unknown[];
        return {
          lexical: row.lexical,
          item: {
            kind: 'task-checkpoint' as const, id: row.id, taskId: input.taskId!, summary: row.summary,
            detailsExcerpt: row.details, detailsTruncated: Boolean(row.details_truncated),
            createdAt: row.created_at, status: 'saved' as const, coverage: JSON.parse(row.coverage) as unknown,
            citations: sources.slice(0, 3), omittedCitationCount: Math.max(0, sources.length - 3),
            verification: 'caller-reported-unverified' as const,
            freshness: 'historical-task-record' as const,
          },
        };
      }),
    ].sort((a, b) => {
      const aObservation = a.item.kind === 'source-observation';
      const bObservation = b.item.kind === 'source-observation';
      if (aObservation !== bObservation) {
        const other = aObservation ? b.item : a.item;
        if (other.kind === 'project-section') return aObservation ? 1 : -1;
      }
      return a.lexical - b.lexical || (a.item.id < b.item.id ? -1 : Number(a.item.id > b.item.id));
    });

    const matches: Array<(typeof ranked)[number]['item']> = [];
    const seen = new Set<string>();
    let used = 2;
    let truncated = sectionRows.length === 24 || checkpointRows.length === 24;
    for (const { item } of ranked) {
      const key = item.kind === 'project-section' || item.kind === 'source-observation' ? item.markdown : item.summary + '\0' + item.detailsExcerpt;
      if (seen.has(key)) continue;
      const bytes = Buffer.byteLength(JSON.stringify(item)) + Number(matches.length > 0);
      if (matches.length >= MAX_RESULTS || used + bytes > MAX_CONTEXT_BYTES) {
        truncated = true;
        continue;
      }
      seen.add(key);
      matches.push(item);
      used += bytes;
    }
    return {
      projectId: input.projectId, taskId: input.taskId ?? null, freshness, matches, truncated,
      limitations: [
        'Lexical matches use shared words and stems. Query synonyms or conceptual relevance can be missed.',
        'Checkpoint results preserve task continuity and are caller-reported and unverified.',
        ...(matches.length === 0 ? ['No eligible lexical matches.'] : []),
      ],
    };
  })();
}
