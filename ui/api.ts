export type Citation = { commit: string; path: string; blob: string };
export type CitationRange = Citation & { startLine: number; endLine: number };
export type ReviewEvidence = { method: 'human-review'; reviewer: string; rationale: string; jobId: string; citations: CitationRange[] };
export type ProjectSection = {
  id: string; documentKey?: string; parentId?: string | null; title?: string; category: string; markdown?: string; citation: Citation; citations?: CitationRange[];
  reviewEvidence?: ReviewEvidence | null; verification?: string; freshness?: string;
};
export type KnowledgeCoverage = {
  inventory: { status: 'complete' | 'partial' | 'unknown'; eligibleFiles: number; totalFiles: number; omissions: string[] };
  providerInput: { status: 'none' | 'complete' | 'partial'; sourceFiles: number; inputBytes: number; omissions: string[] };
  documentation: { status: 'none' | 'partial'; acceptedDocuments: number; citedFiles: number; totalEligibleFiles: number; omissions: string[] };
  verification: { status: 'none' | 'partial' | 'complete'; sourceValidatedDocuments: number; humanAcceptedDocuments: number; proposedDocuments: number };
};
export type InventorySummary = { eligibleFiles: number; totalFiles: number; observations: number };
export type RefreshAttempt = { ordinal: number; status: string; startedAt: string; finishedAt: string | null; error: string | null };
export type RefreshActivity = {
  id: string; status: string; commitId: string | null; error: string | null; createdAt: string;
  mode: 'local' | 'provider'; sourceScope: string[] | null;
  evidence: { mode: string; coverage: 'complete' | 'partial'; notes: string[] } | null;
  coverage?: KnowledgeCoverage;
  attempts: RefreshAttempt[];
};
export type ProjectKnowledgeSummary = {
  branch: string | null; verifiedBranch: string | null; verifiedCommit: string | null; freshness: string;
  sectionCount: number; openReviewCount: number;
  latestRefresh: RefreshActivity | null;
};
export type Project = {
  id: string; name: string; gitRoot?: string; createdAt: string; archivedAt?: string | null;
  knowledge: ProjectKnowledgeSummary;
};
export type ProjectDetail = Omit<Project, 'knowledge'> & { knowledge: Knowledge };
export type Page<T> = { items: T[]; offset: number; limit: number; total: number; hasMore: boolean };
export type Task = { id: string; projectId: string; objective: string; createdAt: string; checkpointCount: number; latestCheckpointAt?: string };
export type Checkpoint = {
  id: string; projectId: string; taskId: string; status: 'saved'; summary: string; details: string;
  sessionAgent: string; sessionId?: string; workspace: string; coverage: { status: string; notes: string };
  sources: Array<{ reference: string; kind: string; verification: string }>; createdAt: string; verification: string;
};
export type TaskRecord = { projectId: string; task: Omit<Task, 'checkpointCount' | 'latestCheckpointAt'>; checkpoints: Checkpoint[]; omittedCheckpointCount: number; truncated: boolean; limitations: string[] };
export type Knowledge = ProjectKnowledgeSummary & {
  projectId: string; observedCommit: string | null; documents: Array<{ id: string; sectionCount: number }>;
  inventory?: InventorySummary; coverage?: KnowledgeCoverage;
  sections: ProjectSection[]; reviewedSections: ProjectSection[]; section: ProjectSection | null;
  jobs: RefreshActivity[]; jobCount: number;
  reviews: Array<{ id: string; reason: string; resolution: string | null; rationale: string | null; reviewer: string | null; resolvedAt: string | null; status: string; commitId: string | null; snapshot: string | null; providerProposal: string | null }>;
};
export type SearchResult = {
  projectId: string; taskId: string | null; freshness: string; truncated: boolean; limitations: string[];
  matches: Array<
    | { kind: 'project-section'; id: string; documentId: string; category: string; markdown: string; citation: Citation; citations?: CitationRange[]; reviewEvidence?: ReviewEvidence | null; verification: string; freshness: string }
    | { kind: 'source-observation'; id: string; path: string; category: string; markdown: string; citation: Citation; verification: string; freshness: string }
    | { kind: 'task-checkpoint'; id: string; taskId: string; summary: string; detailsExcerpt: string; detailsTruncated: boolean; createdAt: string; status: 'saved'; coverage: { status: string }; citations: Array<{ reference: string; kind: string; note?: string; verification: string }>; omittedCitationCount: number; verification: string; freshness: string }
  >;
};
export type ChatResult = SearchResult & { answer: { answer: string; citedRecordIds: string[]; uncertainty: string } | null; message: string };

let token: string | null = null;
export function getSessionToken(): string | null {
  if (token) return token;
  const hashToken = window.location.hash.slice(1);
  token = hashToken || window.sessionStorage.getItem('memories-ui-session');
  if (hashToken) {
    window.sessionStorage.setItem('memories-ui-session', hashToken);
    window.history.replaceState(null, '', window.location.pathname);
  }
  return token;
}

export async function api<T>(path: string): Promise<T> {
  const session = getSessionToken();
  if (!session) throw new Error('This browser session has no access token. Restart `memories ui` and open its latest link.');
  const response = await fetch(`/api${path}`, { headers: { authorization: `Bearer ${session}`, accept: 'application/json' }, credentials: 'same-origin' });
  const payload = await response.json() as { result?: T; error?: string; message?: string };
  if (!response.ok) throw new Error(payload.message ?? payload.error ?? `Request failed (${response.status})`);
  if (!('result' in payload)) throw new Error('The local browser API returned an invalid response.');
  return payload.result as T;
}

export async function apiPost<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const session = getSessionToken();
  if (!session) throw new Error('This browser session has no access token. Restart `memories ui` and open its latest link.');
  const response = await fetch(`/api${path}`, { method: 'POST', headers: { authorization: `Bearer ${session}`, accept: 'application/json', 'content-type': 'application/json' },
    credentials: 'same-origin', body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  const payload = await response.json() as { result?: T; error?: string; message?: string };
  if (!response.ok) throw new Error(payload.message ?? payload.error ?? `Request failed (${response.status})`);
  if (!('result' in payload)) throw new Error('The local browser API returned an invalid response.');
  return payload.result as T;
}
