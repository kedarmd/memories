import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import {
  AlertCircle, ArrowDownRight, BookOpenText, Check, ChevronRight, CircleHelp,
  FileCode2, FolderKanban, HardDrive, History, Layers3, LockKeyhole, Search, Send, Sparkles, X,
} from 'lucide-react';
import { api, apiPost, type ChatResult, type Knowledge, type KnowledgeCoverage, type Page, type Project, type ProjectDetail, type ProjectSection, type RefreshActivity, type SearchResult, type Task, type TaskRecord } from './api.ts';
import { RequestGate } from './request-gate.ts';

type View = 'overview' | 'knowledge' | 'tasks' | 'search' | 'activity' | 'chat';
const categoryLabels: Record<string, string> = { architecture: 'Architecture', modules: 'Modules', conventions: 'Conventions', integrations: 'Integrations', business: 'Business logic' };
const navigation: Array<{ id: View; label: string; icon: typeof FolderKanban }> = [
  { id: 'overview', label: 'Overview', icon: FolderKanban }, { id: 'knowledge', label: 'Knowledge', icon: BookOpenText },
  { id: 'search', label: 'Search', icon: Search }, { id: 'tasks', label: 'Tasks & checkpoints', icon: Layers3 },
  { id: 'activity', label: 'Refresh activity', icon: History }, { id: 'chat', label: 'Memory chat', icon: Sparkles },
];

function formatDate(value?: string): string {
  if (!value) return 'No saved checkpoint';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return value;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}
function shortCommit(value?: string | null): string { return value ? value.slice(0, 8) : 'Not verified yet'; }
function stateTone(value?: string): string {
  if (!value) return 'badge';
  if (['completed', 'current-at-ref-check', 'at-observed-primary', 'git-tree', 'human-review', 'saved'].includes(value)) return 'badge green';
  if (['failed', 'primary-ref-moved', 'citation-commit-mismatch', 'dismissed'].includes(value)) return 'badge red';
  return 'badge amber';
}
function humanState(value?: string | null): string {
  if (!value) return 'Not checked';
  return value.replaceAll('-', ' ');
}
function sectionTitle(section: { id: string; title?: string; markdown?: string }): string {
  return section.title ?? section.markdown?.match(/^#{1,6}\s+(.+)$/mu)?.[1]?.trim() ?? section.id.replaceAll('-', ' ');
}
function projectSubtitle(project: Project): string {
  return project.gitRoot ?? 'Registered project';
}

function EmptyState({ title, children, icon: Icon = CircleHelp }: { title: string; children: React.ReactNode; icon?: typeof BookOpenText }) {
  return <div className="empty-state"><div><Icon size={22} aria-hidden="true"/><strong>{title}</strong>{children}</div></div>;
}

function CoverageSummary({ coverage, inventory, compact = false }: {
  coverage: KnowledgeCoverage | undefined;
  inventory: Knowledge['inventory'] | undefined;
  compact?: boolean;
}) {
  if (!coverage) return <p className="small-meta coverage-unavailable">Coverage breakdown is unavailable for this saved refresh.</p>;
  const inventoryStatus = coverage.inventory.status;
  const providerStatus = coverage.providerInput.status;
  const docStatus = coverage.documentation.status;
  const verificationStatus = coverage.verification.status;
  const statuses = [
    { label: 'Inventory', value: `${coverage.inventory.eligibleFiles} of ${coverage.inventory.totalFiles} files`, status: inventoryStatus },
    { label: 'Provider input', value: providerStatus === 'none' ? 'No provider input' : `${coverage.providerInput.sourceFiles} files · ${coverage.providerInput.inputBytes.toLocaleString()} bytes`, status: providerStatus },
    { label: 'Documentation', value: `${coverage.documentation.acceptedDocuments} accepted · ${coverage.documentation.citedFiles}/${coverage.documentation.totalEligibleFiles} inventoried files cited`, status: docStatus },
    { label: 'Review & verification', value: `${coverage.verification.humanAcceptedDocuments} accepted · ${coverage.verification.sourceValidatedDocuments} source-validated · ${coverage.verification.proposedDocuments} proposed`, status: verificationStatus },
  ];
  const omissions = [...coverage.inventory.omissions, ...coverage.providerInput.omissions, ...coverage.documentation.omissions];
  return <section className={`coverage-summary${compact ? ' compact' : ''}`} aria-label="Knowledge coverage">
    <div className="coverage-heading"><strong>Coverage</strong><span className="small-meta">Inventory, model input, documents and review are tracked separately.</span></div>
    <div className="coverage-grid">{statuses.map((item) => <div className="coverage-cell" key={item.label}>
      <div className="summary-label">{item.label}</div><div className="summary-value">{item.value}</div>
      <span className={stateTone(item.status)}>{humanState(item.status)}</span>
    </div>)}</div>
    {inventory && <p className="small-meta coverage-inventory-note">Source inventory is retained separately ({inventory.observations} observations across {inventory.eligibleFiles} eligible files); it is not published documentation.</p>}
    {omissions.length > 0 && <details className="coverage-omissions"><summary>{omissions.length} coverage note{omissions.length === 1 ? '' : 's'}</summary><ul>{omissions.map((note, index) => <li key={`${note}-${index}`}>{note}</li>)}</ul></details>}
  </section>;
}

type TopicNode<T> = { item: T; children: TopicNode<T>[] };
function buildTopicTree<T extends { id: string; parentId?: string | null; title?: string; markdown?: string }>(items: T[]): TopicNode<T>[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const children = new Map<string, T[]>();
  for (const item of items) {
    if (!item.parentId || !byId.has(item.parentId) || item.parentId === item.id) continue;
    const siblings = children.get(item.parentId) ?? [];
    siblings.push(item); children.set(item.parentId, siblings);
  }
  const compare = (a: T, b: T) => sectionTitle(a).localeCompare(sectionTitle(b));
  const roots = items.filter((item) => !item.parentId || !byId.has(item.parentId) || item.parentId === item.id).sort(compare);
  if (roots.length === 0) roots.push(...[...items].sort(compare));
  const visited = new Set<string>();
  const build = (item: T): TopicNode<T> | null => {
    if (visited.has(item.id)) return null;
    visited.add(item.id);
    return { item, children: (children.get(item.id) ?? []).sort(compare).flatMap((child) => {
      const node = build(child); return node ? [node] : [];
    }) };
  };
  const tree = roots.flatMap((item) => { const node = build(item); return node ? [node] : []; });
  // Malformed legacy cycles remain reachable as top-level entries instead of disappearing.
  for (const item of [...items].sort(compare)) if (!visited.has(item.id)) { const node = build(item); if (node) tree.push(node); }
  return tree;
}

function TopicNavigation({ items, selectedId, onSelect }: { items: ProjectSection[]; selectedId: string; onSelect: (id: string) => void }) {
  const render = (nodes: TopicNode<ProjectSection>[]) => <ul className="doc-tree">{nodes.map(({ item, children }) => <li key={item.id}>
    <button className="doc-item" aria-current={selectedId === item.id ? 'page' : undefined} type="button" onClick={() => onSelect(item.id)}>
      <span>{sectionTitle(item)}</span><span className="doc-item-meta">{categoryLabels[item.category] ?? item.category}</span>
    </button>{children.length > 0 && render(children)}
  </li>)}</ul>;
  return <nav className="panel doc-nav" aria-label="Project documentation topics">{render(buildTopicTree(items))}</nav>;
}

function Citation({ source }: { source: ProjectSection['citation'] }) {
  const range = 'startLine' in source && 'endLine' in source ? `:${String(source.startLine)}-${String(source.endLine)}` : '';
  return <span className="citation" title={`${source.path}${range} · ${source.commit} · ${source.blob}`}><FileCode2 size={12} aria-hidden="true"/><span>{source.path}{range}</span><span aria-hidden="true">·</span><span>{shortCommit(source.commit)}</span></span>;
}

function ReviewAttribution({ evidence }: { evidence: NonNullable<ProjectSection['reviewEvidence']> }) {
  return <div className="callout"><Check size={13}/><span>Reviewed by {evidence.reviewer}. {evidence.rationale} <span className="small-meta">Review job {evidence.jobId}</span></span></div>;
}

function RefreshEvidence({ job, compact = false }: { job: RefreshActivity; compact?: boolean }) {
  return <div className="refresh-evidence">
    <div className="task-meta"><span>{job.mode === 'provider' ? 'Provider refresh' : 'Local refresh'}</span>
      {job.evidence ? <span>Recorded evidence coverage: {job.evidence.coverage}</span> : <span>No evidence snapshot recorded</span>}
      {job.sourceScope ? <span>Scoped to {job.sourceScope.length} selected source path{job.sourceScope.length === 1 ? '' : 's'}</span> : <span>No explicit path scope recorded</span>}
    </div>
    {job.coverage && <CoverageSummary coverage={job.coverage} inventory={undefined} compact={compact}/>}
    {!compact && job.sourceScope && <details><summary>Selected source paths ({job.sourceScope.length})</summary><ul>{job.sourceScope.map((path) => <li key={path}><code>{path}</code></li>)}</ul></details>}
    {!compact && job.evidence?.notes.map((note, index) => <p className="small-meta" key={`${job.id}-note-${index}`}>{note}</p>)}
    {job.attempts.length ? <div className="attempt-list"><strong>{job.attempts.length} recorded attempt{job.attempts.length === 1 ? '' : 's'}</strong>
      {job.attempts.map((attempt) => <div className="attempt-row" key={`${job.id}-${attempt.ordinal}`}><span className={stateTone(attempt.status)}>{humanState(attempt.status)}</span><span>Attempt {attempt.ordinal} · {formatDate(attempt.startedAt)}</span>{attempt.error && <span>{attempt.error}</span>}</div>)}
    </div> : <p className="small-meta">No attempt record is available for this job.</p>}
  </div>;
}

type StoredReviewSnapshot = { commit: string; base: string | null; mode: string; coverage: string; notes: string[]; inventoryFiles?: number; sections?: Array<{
  id: string; title?: string; category: string; markdown: string; citation: ProjectSection['citation']; citations?: NonNullable<ProjectSection['citations']>;
}> };
type ProposedTopic = { id: string; parentId: string | null; documentKey?: string; title: string; category: string; markdown: string; citations: NonNullable<ProjectSection['citations']>; previous?: StoredReviewProposal['sections'][number]['previous'] };
type StoredReviewProposal = { status: string; coverage?: KnowledgeCoverage; sections: Array<{ documentKey?: string; parentKey?: string | null; title: string; category: string; markdown: string; citations: NonNullable<ProjectSection['citations']>; previous?: { title: string; markdown: string; sourcePaths: string[]; citations: ReviewCitation[]; omittedSourcePaths: string[] } }>; observations: Array<{
  proposalId: string; explanation: string; citations: NonNullable<ProjectSection['citations']>;
}>; uncertainties: string[] };

function parseStoredJson<T>(value: string | null): T | null {
  if (!value) return null;
  try { return JSON.parse(value) as T; } catch { return null; }
}

type ReviewCitation = ProjectSection['citation'] | NonNullable<ProjectSection['citations']>[number];
function ReviewCitations({ citations }: { citations?: ReviewCitation[] }) {
  if (!citations?.length) return <p className="small-meta">No source citations were recorded for this item.</p>;
  return <div className="toolbar">{citations.map((source, index) => <Citation key={`${source.path}-${source.blob}-${index}`} source={source}/> )}</div>;
}

function ReviewEvidence({ snapshotText, proposalText }: { snapshotText: string | null; proposalText: string | null }) {
  const snapshot = parseStoredJson<StoredReviewSnapshot>(snapshotText);
  const proposal = parseStoredJson<StoredReviewProposal>(proposalText);
  const proposalTopics: ProposedTopic[] = proposal?.sections.map((section, index) => ({
    ...section, id: section.documentKey ?? `proposal-${index}`, parentId: section.parentKey ?? null,
  })) ?? [];
  return <div className="review-evidence">
    {snapshot && <details><summary>Previous evidence · {snapshot.inventoryFiles ?? snapshot.sections?.length ?? 0} inventory observation{(snapshot.inventoryFiles ?? snapshot.sections?.length ?? 0) === 1 ? '' : 's'}</summary>
      <p className="small-meta">Observed commit {shortCommit(snapshot.commit)}{snapshot.base ? ` from ${shortCommit(snapshot.base)}` : ' · initial snapshot'} · {snapshot.mode} scan · {snapshot.coverage} coverage. This is a saved scan snapshot; current repository files are not read here.</p>
      {snapshot.notes.map((note, index) => <p className="small-meta" key={`snapshot-note-${index}`}>{note}</p>)}
      {(snapshot.sections ?? []).slice(0, 20).map((section) => <article className="result-card" key={section.id}><h3 className="result-title">{section.title ?? section.id} <span className="small-meta">· {section.category}</span></h3><p className="result-text">{section.markdown}</p><ReviewCitations citations={section.citations ?? [section.citation]}/></article>)}
      {(snapshot.inventoryFiles ?? 0) > 20 && <p className="small-meta">Showing the inventory count only; source observations remain available through labelled search.</p>}
    </details>}
    {proposal && <details><summary>Proposed documentation · {proposal.sections.length} topic{proposal.sections.length === 1 ? '' : 's'} · {proposal.status} · not published</summary>
      <p className="small-meta">This proposal is unverified. Check each source reference and uncertainty before deciding; citation presence does not prove a claim.</p>
      {proposal.coverage && <CoverageSummary coverage={proposal.coverage} inventory={undefined} compact/>}
      <div className="review-topic-tree">{buildTopicTree(proposalTopics).map(({ item, children }) => <ProposalTopic key={item.id} item={item} children={children} previous={item.previous}/>)}</div>
      {proposal.observations.map((observation) => <article className="result-card" key={observation.proposalId}><h3 className="result-title">Reconciliation note · {observation.proposalId}</h3><p className="result-text">{observation.explanation}</p><ReviewCitations citations={observation.citations}/></article>)}
      {proposal.uncertainties.map((uncertainty, index) => <p className="callout" key={`proposal-uncertainty-${index}`}><CircleHelp size={13}/><span>{uncertainty}</span></p>)}
    </details>}
    {!snapshot && !proposal && <p className="small-meta">No parseable evidence snapshot or proposal is available. Resolution is still explicit and requires your rationale.</p>}
  </div>;
}

function ProposalTopic({ item, children, previous }: { item: ProposedTopic; children: TopicNode<ProposedTopic>[]; previous?: StoredReviewProposal['sections'][number]['previous'] }) {
  return <div className="proposal-topic"><details>
    <summary><span>{sectionTitle(item)}</span><span className="doc-item-meta">{categoryLabels[item.category] ?? item.category} · {item.citations?.length ?? 0} citations</span></summary>
    <article className="proposal-topic-body"><p className="result-text">{item.markdown}</p><ReviewCitations citations={item.citations}/>
      {previous && <details open className="reconciliation-previous"><summary>Existing accepted version · accepting replaces this text and its citations</summary>
        <p className="result-text">{previous.markdown}</p><ReviewCitations citations={previous.citations}/>
        {previous.omittedSourcePaths.length > 0 && <p className="callout"><CircleHelp size={13}/><span>These prior source paths are not cited by the proposed replacement: {previous.omittedSourcePaths.join(', ')}.</span></p>}
      </details>}
    </article>
    {children.length > 0 && <div className="proposal-topic-children">{children.map((child) => <ProposalTopic key={child.item.id} item={child.item} children={child.children} previous={child.item.previous}/>)}</div>}
  </details></div>;
}

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectPage, setProjectPage] = useState<Page<Project> | null>(null);
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  const [addingProject, setAddingProject] = useState(false);
  const [repositoryPath, setRepositoryPath] = useState('');
  const [repositoryPreview, setRepositoryPreview] = useState<ProjectPreview | null>(null);
  const [newProjectId, setNewProjectId] = useState('');
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectBranch, setNewProjectBranch] = useState('');
  const [initialRefresh, setInitialRefresh] = useState(false);
  const [projectNotice, setProjectNotice] = useState('');
  const [editingSettings, setEditingSettings] = useState(false);
  const [settingsPreview, setSettingsPreview] = useState<ProjectUpdatePreview | null>(null);
  const [settingsName, setSettingsName] = useState('');
  const [settingsPath, setSettingsPath] = useState('');
  const [settingsBranch, setSettingsBranch] = useState('');
  const [projectId, setProjectId] = useState(() => window.sessionStorage.getItem('memories-ui-project') ?? '');
  const requestGate = useRef(new RequestGate(projectId));
  const chatAbort = useRef<AbortController | null>(null);
  const reviewAbort = useRef<AbortController | null>(null);
  const selectionVersion = useRef(0);
  const repositoryPreviewVersion = useRef(0);
  const settingsPreviewVersion = useRef(0);
  const [view, setView] = useState<View>('overview');
  const [knowledge, setKnowledge] = useState<Knowledge | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [taskPage, setTaskPage] = useState<Page<Task> | null>(null);
  const [selectedSection, setSelectedSection] = useState('');
  const [taskRecord, setTaskRecord] = useState<TaskRecord | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const [query, setQuery] = useState('');
  const [taskFilter, setTaskFilter] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [chatQuestion, setChatQuestion] = useState('');
  const [chatTaskId, setChatTaskId] = useState('');
  const [chatConsent, setChatConsent] = useState(false);
  const [chatResult, setChatResult] = useState<ChatResult | null>(null);
  const [reviewRationales, setReviewRationales] = useState<Record<string, string>>({});
  const [reviewerName, setReviewerName] = useState('');

  const project = useMemo(() => projects.find((item) => item.id === projectId) ?? null, [projectId, projects]);
  const selectedSectionRecord = knowledge?.section ?? null;

  const resetProjectScope = useCallback((id: string, persist = true) => {
    selectionVersion.current += 1;
    requestGate.current.selectProject(id);
    chatAbort.current?.abort(); chatAbort.current = null;
    reviewAbort.current?.abort(); reviewAbort.current = null;
    setProjectId(id);
    if (persist && id) window.sessionStorage.setItem('memories-ui-project', id);
    else window.sessionStorage.removeItem('memories-ui-project');
    setView('overview'); setSelectedSection(''); setTaskRecord(null); setSelectedTaskId('');
    setQuery(''); setTaskFilter(''); setSearchResults(null);
    setKnowledge(null); setTasks([]); setTaskPage(null);
    setChatQuestion(''); setChatTaskId(''); setChatConsent(false); setChatResult(null);
    setReviewRationales({}); setReviewerName('');
    setEditingSettings(false); setSettingsPreview(null); settingsPreviewVersion.current += 1;
    setAddingProject(false); setRepositoryPreview(null); repositoryPreviewVersion.current += 1;
    setInitialRefresh(false);
    setError(''); setProjectNotice(''); setLoading(false);
  }, []);

  const previewRepository = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const requestedPath = repositoryPath.trim();
    const generation = ++repositoryPreviewVersion.current;
    setError(''); setProjectNotice(''); setRepositoryPreview(null); setLoading(true);
    try {
      const preview = await apiPost<ProjectPreview>(`/projects/preview`, { path: requestedPath });
      if (generation !== repositoryPreviewVersion.current || requestedPath !== repositoryPath.trim() || !addingProject) return;
      setRepositoryPreview(preview);
      setNewProjectId(preview.suggestedId);
      setNewProjectName(preview.name);
      setNewProjectBranch(preview.suggestedBranch ?? '');
    } catch (cause) { if (generation === repositoryPreviewVersion.current && addingProject) setError(cause instanceof Error ? cause.message : 'Could not inspect that repository.'); }
    finally { if (generation === repositoryPreviewVersion.current && addingProject) setLoading(false); }
  };

  const submitNewProject = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!repositoryPreview || repositoryPreview.conflictProjectId) return;
    const confirmedPreview = repositoryPreview;
    const previewGeneration = repositoryPreviewVersion.current;
    const isCurrent = requestGate.current.begin('project-register');
    setLoading(true); setError(''); setProjectNotice('');
    try {
      const result = await apiPost<{ project: { id: string }; branch: string | null; branchError: string | null; refresh: unknown; refreshError: string | null }>(`/projects/register`, {
        path: confirmedPreview.gitRoot, expectedGitRoot: confirmedPreview.gitRoot, expectedIdentity: confirmedPreview.identity,
        id: newProjectId.trim(), name: newProjectName.trim(), branch: newProjectBranch.trim() || null, initialRefresh,
      });
      if (!isCurrent() || previewGeneration !== repositoryPreviewVersion.current) return;
      const notice = result.branchError ? `Project added, but its primary branch was not configured: ${result.branchError}` : result.refreshError ? `Project added. The optional local refresh could not be queued: ${result.refreshError}` : result.refresh ? 'Project added and its optional local refresh was queued.' : 'Project added.';
      setShowArchivedProjects(false);
      resetProjectScope(result.project.id);
      setProjectNotice(notice);
      setProjects((current) => current.filter((item) => item.id !== result.project.id));
      setAddingProject(false); setRepositoryPreview(null); setRepositoryPath(''); setInitialRefresh(false);
    } catch (cause) { if (isCurrent() && previewGeneration === repositoryPreviewVersion.current) setError(cause instanceof Error ? cause.message : 'Could not add this project.'); }
    finally { if (isCurrent() && previewGeneration === repositoryPreviewVersion.current) setLoading(false); }
  };

  const previewSettings = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!project) return;
    const projectIdForRequest = project.id;
    const generation = ++settingsPreviewVersion.current;
    const isCurrent = requestGate.current.begin('project-settings-preview');
    setError(''); setSettingsPreview(null); setLoading(true);
    try {
      const preview = await apiPost<ProjectUpdatePreview>(`/projects/${encodeURIComponent(projectIdForRequest)}/settings-preview`, {
        projectId: projectIdForRequest,
        ...(settingsPath.trim() && settingsPath.trim() !== project.gitRoot ? { path: settingsPath.trim() } : {}),
        ...(settingsBranch.trim() && settingsBranch.trim() !== knowledge?.branch ? { branch: settingsBranch.trim() } : {}),
      });
      if (!isCurrent() || generation !== settingsPreviewVersion.current || requestGate.current.projectId !== projectIdForRequest) return;
      setSettingsPreview(preview);
    } catch (cause) { if (isCurrent() && generation === settingsPreviewVersion.current) setError(cause instanceof Error ? cause.message : 'Could not validate these project settings.'); }
    finally { if (isCurrent() && generation === settingsPreviewVersion.current) setLoading(false); }
  };

  const saveSettings = async () => {
    if (!project || !settingsPreview || settingsPreview.activeJobs > 0) return;
    const message = settingsPreview.rootChanged
      ? `Change this project root to ${settingsPreview.gitRoot}? This is allowed only for the same verified Git identity. ${settingsPreview.sessionAssociations} session association(s) will be invalidated, repository-source consent will be revoked, and previous memories remain attached to this project ID.`
      : `Save project settings for “${settingsName.trim()}”?`;
    if (!window.confirm(message)) return;
    const selectedId = project.id;
    const selectedVersion = selectionVersion.current;
    const confirmedPreview = settingsPreview;
    setLoading(true); setError('');
    try {
      const updated = await apiPost<{ projectId: string; name: string; gitRoot: string | null }>(`/projects/${encodeURIComponent(project.id)}/settings`, {
        projectId: project.id, name: settingsName.trim(),
        ...(settingsPreview.rootChanged ? { path: settingsPreview.gitRoot } : {}),
        ...(settingsPreview.branch && settingsPreview.branch !== knowledge?.branch ? { branch: settingsPreview.branch } : {}),
        expectedRevision: settingsPreview.expectedRevision, ...(settingsPreview.identity ? { expectedIdentity: settingsPreview.identity } : {}),
      });
      setProjects((current) => current.map((item) => {
        if (item.id !== updated.projectId) return item;
        const { gitRoot: _oldRoot, ...rest } = item;
        return { ...rest, name: updated.name, ...(updated.gitRoot === null ? {} : { gitRoot: updated.gitRoot }) };
      }));
      if (selectedVersion !== selectionVersion.current || requestGate.current.projectId !== selectedId) return;
      setProjectNotice(confirmedPreview.rootChanged ? 'Project settings updated. Session associations were cleared and repository-source consent was revoked.' : 'Project settings updated.');
      resetProjectScope(selectedId);
      setProjectNotice(confirmedPreview.rootChanged ? 'Project settings updated. Session associations were cleared and repository-source consent was revoked.' : 'Project settings updated.');
      await refreshProject();
    } catch (cause) { if (selectionVersion.current === selectedVersion) setError(cause instanceof Error ? cause.message : 'Could not save project settings.'); }
    finally { if (selectionVersion.current === selectedVersion) setLoading(false); }
  };

  const loadProjects = useCallback(async () => {
    const isCurrent = requestGate.current.begin('project-list');
    setLoading(true); setError('');
    try {
      const page = await api<Page<Project>>(`/projects?offset=0&limit=50${showArchivedProjects ? '&archived=true' : ''}`);
      if (!isCurrent()) return;
      let values = page.items;
      if (showArchivedProjects && projectId && !values.some((value) => value.id === projectId)) {
        const selected = await api<Project | null>(`/projects/${encodeURIComponent(projectId)}`);
        if (!isCurrent()) return;
        if (selected?.archivedAt) values = [...values, selected];
      }
      setProjects(values);
      setProjectPage(page);
      const next = values.some((value) => value.id === projectId) ? projectId : values[0]?.id ?? '';
      if (next !== projectId) resetProjectScope(next);
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not load registered projects.'); }
    finally { if (isCurrent()) setLoading(false); }
  }, [projectId, showArchivedProjects, resetProjectScope]);

  const loadMoreProjects = async () => {
    if (!projectPage?.hasMore) return;
    const isCurrent = requestGate.current.begin('project-page');
    setError('');
    try {
      const offset = projectPage.offset + projectPage.items.length;
      const next = await api<Page<Project>>(`/projects?offset=${offset}&limit=${projectPage.limit}${showArchivedProjects ? '&archived=true' : ''}`);
      if (!isCurrent()) return;
      setProjects((current) => [...current, ...next.items.filter((item) => !current.some(({ id }) => id === item.id))]);
      setProjectPage(next);
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not load more projects.'); }
  };

  const archiveSelectedProject = async () => {
    if (!project || project.archivedAt || !window.confirm(`Archive “${project.name}”? It will leave the active list. Its tasks, checkpoints, knowledge and settings will be kept. Active session associations will be invalidated; queued or running jobs must finish first.`)) return;
    const selectedId = project.id;
    const isCurrent = requestGate.current.begin('archive-project');
    setLoading(true); setError('');
    try {
      await apiPost(`/projects/${encodeURIComponent(selectedId)}/archive`, {});
      if (!isCurrent() || requestGate.current.projectId !== selectedId) {
        setProjects((current) => current.filter((item) => item.id !== selectedId));
        return;
      }
      resetProjectScope('');
      setProjects((current) => current.filter((item) => item.id !== selectedId));
      await loadProjects();
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not archive this project.'); }
    finally { if (isCurrent()) setLoading(false); }
  };

  const restoreSelectedProject = async () => {
    if (!project?.archivedAt) return;
    const selectedId = project.id;
    const isCurrent = requestGate.current.begin('restore-project');
    setLoading(true); setError('');
    try {
      const preview = await apiPost<{ gitRoot: string | null; identity: string | null; identityStatus: 'not-configured' | 'legacy-unverified' | 'verified' }>(`/projects/${encodeURIComponent(selectedId)}/restore-preview`, {});
      if (!isCurrent() || requestGate.current.projectId !== selectedId) return;
      const identityNote = preview.identityStatus === 'legacy-unverified'
        ? ` The historic Git identity was not recorded. Confirm you recognize the current repository at ${preview.gitRoot}; this only verifies the repository currently at that path.`
        : preview.gitRoot ? ` Verified repository: ${preview.gitRoot}.` : '';
      if (!window.confirm(`Restore “${project.name}” to the active project list?${identityNote}`)) return;
      await apiPost(`/projects/${encodeURIComponent(selectedId)}/restore`, { ...(preview.identity ? { expectedIdentity: preview.identity } : {}) });
      if (!isCurrent() || requestGate.current.projectId !== selectedId) {
        setProjects((current) => current.filter((item) => item.id !== selectedId));
        return;
      }
      resetProjectScope('');
      setProjects((current) => current.filter((item) => item.id !== selectedId));
      setShowArchivedProjects(false);
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not restore this project.'); }
    finally { if (isCurrent()) setLoading(false); }
  };

  const loadMoreTasks = async () => {
    if (!projectId || !taskPage?.hasMore) return;
    const requestedProjectId = projectId;
    const isCurrent = requestGate.current.begin('task-page');
    setError('');
    try {
      const offset = taskPage.offset + taskPage.items.length;
      const next = await api<Page<Task>>(`/projects/${encodeURIComponent(requestedProjectId)}/tasks?offset=${offset}&limit=${taskPage.limit}`);
      if (!isCurrent() || next.items.some((task) => task.projectId !== requestedProjectId)) return;
      setTasks((current) => [...current, ...next.items.filter((item) => !current.some(({ id }) => id === item.id))]);
      setTaskPage(next);
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not load more tasks.'); }
  };

  useEffect(() => { void loadProjects(); }, [loadProjects]);

  useEffect(() => {
    if (!projectId) { setKnowledge(null); setTasks([]); setTaskPage(null); return; }
    let current = true;
    const isCurrent = requestGate.current.begin('project-read');
    setKnowledge(null); setTasks([]); setSelectedSection(''); setTaskRecord(null); setSelectedTaskId('');
    setLoading(true); setError('');
    Promise.all([
      api<Knowledge>(`/projects/${encodeURIComponent(projectId)}/knowledge`),
      api<Page<Task>>(`/projects/${encodeURIComponent(projectId)}/tasks?offset=0&limit=50`),
    ]).then(([nextKnowledge, nextTaskPage]) => {
      if (!current || !isCurrent() || nextKnowledge.projectId !== projectId || nextTaskPage.items.some((task) => task.projectId !== projectId)) return;
      setKnowledge(nextKnowledge); setTasks(nextTaskPage.items); setTaskPage(nextTaskPage);
      const available = [...nextKnowledge.sections, ...nextKnowledge.reviewedSections];
      if (!available.some((section) => section.id === selectedSection)) setSelectedSection(available[0]?.id ?? '');
    }).catch((cause: unknown) => {
      if (current && isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not load project information.');
    }).finally(() => { if (current && isCurrent()) setLoading(false); });
    return () => { current = false; };
  }, [projectId]);

  useEffect(() => {
    if (!projectId || view !== 'knowledge' || !selectedSection) return;
    let current = true;
    const isCurrent = requestGate.current.begin('section-read');
    api<Knowledge>(`/projects/${encodeURIComponent(projectId)}/knowledge/sections?id=${encodeURIComponent(selectedSection)}`)
      .then((value) => { if (current && isCurrent() && value.projectId === projectId && value.section?.id === selectedSection) setKnowledge(value); })
      .catch((cause: unknown) => { if (current && isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not load this document section.'); });
    return () => { current = false; };
  }, [projectId, selectedSection, view]);

  const refreshProject = useCallback(async () => {
    if (!projectId) return;
    const requestedProjectId = projectId;
    const isCurrent = requestGate.current.begin('refresh-project');
    try {
      const [nextProject, nextTaskPage] = await Promise.all([
        api<ProjectDetail>(`/projects/${encodeURIComponent(requestedProjectId)}`),
        api<Page<Task>>(`/projects/${encodeURIComponent(requestedProjectId)}/tasks?offset=0&limit=50`),
      ]);
      if (!isCurrent() || nextProject.id !== requestedProjectId || nextTaskPage.items.some((task) => task.projectId !== requestedProjectId)) return;
      setKnowledge(nextProject.knowledge); setTasks(nextTaskPage.items); setTaskPage(nextTaskPage);
      setProjects((current) => current.map((item) => item.id === nextProject.id ? nextProject : item));
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not refresh the displayed local records.'); }
  }, [projectId]);

  const chooseProject = (id: string) => {
    if (id === projectId) return;
    resetProjectScope(id);
  };
  const chooseSection = (id: string) => {
    setKnowledge((value) => value ? { ...value, section: null } : value);
    if (id === selectedSection && view === 'knowledge' && projectId) {
      const requestedProjectId = projectId;
      const isCurrent = requestGate.current.begin('section-read');
      void api<Knowledge>(`/projects/${encodeURIComponent(requestedProjectId)}/knowledge/sections?id=${encodeURIComponent(id)}`)
        .then((value) => { if (isCurrent() && value.projectId === requestedProjectId && value.section?.id === id) setKnowledge(value); })
        .catch((cause: unknown) => { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not load this document section.'); });
    } else setSelectedSection(id);
  };
  const showTask = async (id: string) => {
    if (!projectId) return;
    const requestedProjectId = projectId;
    const isCurrent = requestGate.current.begin('task-detail');
    setSelectedTaskId(id); setView('tasks'); setTaskRecord(null); setLoading(true); setError('');
    try {
      const record = await api<TaskRecord>(`/projects/${encodeURIComponent(requestedProjectId)}/tasks/${encodeURIComponent(id)}`);
      if (isCurrent() && record.projectId === requestedProjectId && record.task.id === id) setTaskRecord(record);
    }
    catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Could not load this task.'); }
    finally { if (isCurrent()) setLoading(false); }
  };
  const search = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectId || !query.trim()) return;
    const requestedProjectId = projectId;
    const requestedTaskId = taskFilter || null;
    const isCurrent = requestGate.current.begin('search');
    setLoading(true); setError(''); setSearchResults(null);
    try {
      const params = new URLSearchParams({ q: query.trim() });
      if (requestedTaskId) params.set('taskId', requestedTaskId);
      const result = await api<SearchResult>(`/projects/${encodeURIComponent(requestedProjectId)}/search?${params.toString()}`);
      if (isCurrent() && result.projectId === requestedProjectId && result.taskId === requestedTaskId) setSearchResults(result);
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Search could not be completed.'); }
    finally { if (isCurrent()) setLoading(false); }
  };
  const openSearchItem = (item: SearchResult['matches'][number]) => {
    if (item.kind === 'project-section') { setSelectedSection(item.id); setView('knowledge'); }
    else if (item.kind === 'task-checkpoint') void showTask(item.taskId);
  };

  const renderOverview = () => project && knowledge && <>
    <div className="heading-row">
      <div><div className="eyebrow">Project overview</div><h1>{project.name}</h1><p className="subtitle" title={projectSubtitle(project)}>{projectSubtitle(project)}</p></div>
      <button className="button secondary" type="button" onClick={() => void refreshProject()} aria-label="Reload saved project information"><ArrowDownRight size={14}/>Reload</button>
    </div>
    <div className="overview-grid">
      <section className="panel panel-pad" aria-labelledby="knowledge-status-heading">
        <div className="panel-header"><div className="panel-title"><BookOpenText size={16}/><h2 id="knowledge-status-heading">Project knowledge</h2></div><span className={stateTone(knowledge.freshness)}>{humanState(knowledge.freshness)}</span></div>
        {knowledge.verifiedCommit ? <div className="callout"><AlertCircle size={14}/><span>Last verified at <code>{shortCommit(knowledge.verifiedCommit)}</code>{knowledge.verifiedBranch ? ` on ${knowledge.verifiedBranch}` : ''}. Current primary branch: {knowledge.branch ?? 'not configured'}. This view uses saved knowledge and does not check the current Git ref.</span></div> : <div className="callout"><CircleHelp size={14}/><span>No verified project refresh is recorded. Browser reads do not enqueue refresh work. Starting Memories may resume work that was already authorized and queued.</span></div>}
        <div className="knowledge-summary space-top">
          <div className="summary-cell"><div className="summary-label">Primary branch</div><div className="summary-value">{knowledge.branch ?? 'Not configured'}</div></div>
          <div className="summary-cell"><div className="summary-label">Verified commit</div><div className="summary-value"><code>{shortCommit(knowledge.verifiedCommit)}</code></div></div>
          <div className="summary-cell"><div className="summary-label">Accepted documents</div><div className="summary-value">{knowledge.sectionCount}</div></div>
          <div className="summary-cell"><div className="summary-label">Open review items</div><div className="summary-value">{project.knowledge.openReviewCount}</div></div>
        </div>
        <CoverageSummary coverage={knowledge.coverage} inventory={knowledge.inventory} compact/>
        <hr className="section-divider"/>
        <div className="panel-header"><h3>Documentation topics</h3><button className="inline-link auto-width" type="button" onClick={() => setView('knowledge')}>Browse all <ChevronRight size={13}/></button></div>
        {knowledge.sections.length + knowledge.reviewedSections.length === 0 ? <p className="small-meta">No accepted project documents yet. Source inventory remains separate.</p> : <div className="inline-list">
          {[...knowledge.sections, ...knowledge.reviewedSections].filter((item) => !item.parentId || ![...knowledge.sections, ...knowledge.reviewedSections].some((candidate) => candidate.id === item.parentId)).slice(0, 7).map((item) => <button className="inline-link" key={item.id} type="button" onClick={() => { setSelectedSection(item.id); setView('knowledge'); }}><span>{sectionTitle(item)}</span><span className="count">{categoryLabels[item.category] ?? item.category}</span></button>)}
        </div>}
      </section>
      <aside className="panel panel-pad">
        <div className="panel-header"><div className="panel-title"><Layers3 size={16}/><h2>In this project</h2></div></div>
        <div className="inline-list">
          <button className="inline-link" type="button" onClick={() => setView('knowledge')}><span>Accepted documents</span><span className="count">{knowledge.sections.length + knowledge.reviewedSections.length}</span></button>
          <button className="inline-link" type="button" onClick={() => setView('tasks')}><span>Tasks</span><span className="count">{taskPage?.total ?? tasks.length}</span></button>
          <button className="inline-link" type="button" onClick={() => setView('activity')}><span>Open review items</span><span className="count">{project.knowledge.openReviewCount}</span></button>
        </div>
        <hr className="section-divider"/>
        <div className="panel-header"><h3>Latest refresh</h3><button className="inline-link auto-width" type="button" onClick={() => setView('activity')}>Activity <ChevronRight size={13}/></button></div>
        {knowledge.latestRefresh ? <><div className="status-row"><span className={`status-dot ${knowledge.latestRefresh.status === 'completed' ? 'good' : knowledge.latestRefresh.status === 'failed' ? 'bad' : 'warn'}`}/><span>{humanState(knowledge.latestRefresh.status)}</span><span className="small-meta">{shortCommit(knowledge.latestRefresh.commitId)}</span></div><RefreshEvidence job={knowledge.latestRefresh} compact/></> : <p className="small-meta">No refresh jobs recorded.</p>}
        <p className="footer-note">Refresh status is shown for inspection. Start or resolve jobs through the explicit Memories workflow.</p>
      </aside>
    </div>
  </>;

  const renderKnowledge = () => <>
    <div className="heading-row"><div><div className="eyebrow">Current project knowledge</div><h1>Knowledge</h1><p className="subtitle">Browse saved technical documentation with its source and verification state.</p></div></div>
    {knowledge && <CoverageSummary coverage={knowledge.coverage} inventory={knowledge.inventory}/>}
    {!knowledge || knowledge.sections.length + knowledge.reviewedSections.length === 0 ? <section className="panel"><EmptyState title="No accepted project documentation">{knowledge?.inventory?.observations ? `The source inventory contains ${knowledge.inventory.observations} observations across ${knowledge.inventory.eligibleFiles} eligible files. Inventory supports change detection and citations; it is not published documentation.` : 'Accepted current-state documents will appear here after explicit review. Browser reads do not start a refresh.'}</EmptyState></section> : <div className="doc-layout">
      <TopicNavigation items={[...knowledge.sections, ...knowledge.reviewedSections]} selectedId={selectedSection} onSelect={chooseSection}/>
      <article className="panel article">
        {!selectedSectionRecord ? <div className="loading">Select a section to read its saved content.</div> : <>
          <div className="article-title-row"><div><div className="eyebrow">{categoryLabels[selectedSectionRecord.category] ?? selectedSectionRecord.category}</div><h1>{sectionTitle(selectedSectionRecord)}</h1></div><span className={stateTone(selectedSectionRecord.verification)}>{humanState(selectedSectionRecord.verification ?? 'git-tree')}</span></div>
          <div className="toolbar space-bottom">{(selectedSectionRecord.citations?.length ? selectedSectionRecord.citations : [selectedSectionRecord.citation]).map((source, index) => <Citation key={`${source.path}-${source.blob}-${index}`} source={source}/>)}<span className={stateTone(selectedSectionRecord.freshness)}>{humanState(selectedSectionRecord.freshness)}</span></div>
          {selectedSectionRecord.reviewEvidence && <ReviewAttribution evidence={selectedSectionRecord.reviewEvidence}/>}
          {selectedSectionRecord.markdown ? <div className="article-body"><Markdown>{selectedSectionRecord.markdown}</Markdown></div> : <div className="loading">Loading section…</div>}
          <p className="footer-note">Citations identify saved source evidence. Their presence does not independently prove semantic correctness.</p>
        </>}
      </article>
    </div>}
  </>;

  const renderTasks = () => <>
    <div className="heading-row"><div><div className="eyebrow">Historical work</div><h1>Tasks & checkpoints</h1><p className="subtitle">Task history stays separate from current project documentation. Saved means persisted; it does not mean extracted or verified.</p></div></div>
    {!selectedTaskId && taskPage && taskPage.total > 0 && <div className="small-meta">Showing {tasks.length} of {taskPage.total} tasks.</div>}
    {selectedTaskId ? taskRecord && taskRecord.projectId === projectId && taskRecord.task.id === selectedTaskId ? <>
      <div className="panel panel-pad task-summary"><div className="panel-header"><div><div className="eyebrow">Task</div><h2 className="space-above-small">{taskRecord.task.objective}</h2></div><button className="button secondary" type="button" onClick={() => { requestGate.current.cancel('task-detail'); setSelectedTaskId(''); setTaskRecord(null); }}>All tasks</button></div><div className="task-meta"><span>ID {taskRecord.task.id}</span><span>Created {formatDate(taskRecord.task.createdAt)}</span><span>{taskRecord.checkpoints.length} of {taskRecord.checkpoints.length + taskRecord.omittedCheckpointCount} saved checkpoint{taskRecord.checkpoints.length + taskRecord.omittedCheckpointCount === 1 ? '' : 's'}</span></div>{taskRecord.truncated && <p className="footer-note">Showing the 20 most recent checkpoints. {taskRecord.omittedCheckpointCount} older checkpoint{taskRecord.omittedCheckpointCount === 1 ? ' is' : 's are'} not displayed.</p>}</div>
      {taskRecord.checkpoints.length === 0 ? <section className="panel"><EmptyState title="No checkpoints saved">This task does not have saved checkpoint records yet.</EmptyState></section> : <div className="task-list">{taskRecord.checkpoints.map((checkpoint) => <article className="checkpoint-card" key={checkpoint.id}>
        <div className="checkpoint-top"><div><div className="result-title">{checkpoint.summary}</div><div className="task-meta"><span className="badge green"><Check size={10}/>Saved</span><span>{formatDate(checkpoint.createdAt)}</span><span>{checkpoint.sessionAgent}</span><span>Coverage: {checkpoint.coverage.status}</span></div></div><span className="small-meta">{checkpoint.id}</span></div>
        <div className="checkpoint-content">{checkpoint.details}</div>
        <div className="task-meta"><span>Session: {checkpoint.sessionId ?? 'Not recorded'}</span><span title={checkpoint.workspace}>Workspace: {checkpoint.workspace}</span></div>
        {checkpoint.coverage.notes && <p className="small-meta">Coverage note: {checkpoint.coverage.notes}</p>}
        {checkpoint.sources.length > 0 && <div className="checkpoint-sources">{checkpoint.sources.map((source, index) => <span className="citation" key={`${source.reference}-${index}`} title="Caller-reported source; not independently verified"><FileCode2 size={11}/>{source.reference}<span className="badge amber">unverified</span></span>)}</div>}
      </article>)}</div>}
    </> : <div className="panel loading" role="status">Loading saved task details… <button className="button secondary" type="button" onClick={() => { requestGate.current.cancel('task-detail'); setSelectedTaskId(''); setTaskRecord(null); }}>All tasks</button></div> : tasks.length === 0 ? <section className="panel"><EmptyState title="No tasks recorded">Explicitly created tasks will appear here, along with saved checkpoints and their provenance.</EmptyState></section> : <div className="task-list">{tasks.map((task) => <button className="task-card" key={task.id} type="button" onClick={() => void showTask(task.id)}><div className="task-top"><span className="task-title">{task.objective}</span><ChevronRight size={15} color="#7f9186"/></div><span className="task-meta"><span>{task.id}</span><span>{task.checkpointCount} saved checkpoint{task.checkpointCount === 1 ? '' : 's'}</span><span>Created {formatDate(task.createdAt)}</span>{task.latestCheckpointAt && <span>Latest {formatDate(task.latestCheckpointAt)}</span>}</span></button>)}</div>}
    {!selectedTaskId && taskPage?.hasMore && <button className="button secondary load-more-button" type="button" onClick={() => void loadMoreTasks()}>Load more tasks <span>{tasks.length} of {taskPage.total}</span></button>}
  </>;

  const renderSearch = () => <>
    <div className="heading-row"><div><div className="eyebrow">Lexical retrieval</div><h1>Search knowledge</h1><p className="subtitle">Search saved project sections, or choose one task to include its checkpoint history. Search uses FTS5 and makes no model call.</p></div></div>
    <form className="search-toolbar" onSubmit={(event) => void search(event)}>
      <div className="search-box"><Search size={16}/><input aria-label="Search project knowledge" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search architecture, modules, decisions…"/><button className="button" type="submit" disabled={!query.trim() || loading}><Search size={13}/>Search</button></div>
      <label className="sr-only" htmlFor="search-task">Include task history</label><select id="search-task" className="select" value={taskFilter} onChange={(event) => setTaskFilter(event.target.value)}><option value="">Project knowledge only</option>{tasks.map((task) => <option key={task.id} value={task.id}>Include: {task.objective}</option>)}</select>
      {taskPage?.hasMore && <button className="button secondary load-search-tasks" type="button" onClick={() => void loadMoreTasks()}>Load more tasks</button>}
    </form>
    {searchResults && <><div className="task-meta space-top"><span>{searchResults.matches.length} result{searchResults.matches.length === 1 ? '' : 's'}</span><span className={stateTone(searchResults.freshness)}>{humanState(searchResults.freshness)}</span>{searchResults.truncated && <span className="badge amber">Results bounded</span>}</div>
      {searchResults.matches.length ? <div className="search-results">{searchResults.matches.map((item) => <article className="result-card" key={`${item.kind}-${item.id}`}>
        <div className="result-top"><div><p className="eyebrow">{item.kind === 'project-section' ? `Project · ${categoryLabels[item.category] ?? item.category}` : item.kind === 'source-observation' ? 'Source inventory · deterministic observation' : `Task · ${item.taskId}`}</p><h2 className="result-title">{item.kind === 'project-section' ? sectionTitle(item) : item.kind === 'source-observation' ? item.path : item.summary}</h2></div><span className={stateTone(item.freshness)}>{humanState(item.freshness)}</span></div>
        <p className="result-text">{item.kind === 'project-section' || item.kind === 'source-observation' ? item.markdown.replace(/[#>*`_]/g, ' ').replace(/\s+/g, ' ').trim() : item.detailsExcerpt}</p>
        <div className="toolbar">{item.kind === 'project-section' ? <>{(item.citations?.length ? item.citations : [item.citation]).map((source, index) => <Citation key={`${source.path}-${source.blob}-${index}`} source={source}/>)}<span className={stateTone(item.verification)}>{humanState(item.verification)}</span>{item.reviewEvidence && <ReviewAttribution evidence={item.reviewEvidence}/>}</> : item.kind === 'source-observation' ? <><Citation source={item.citation}/><span className="badge amber">Inventory observation · not accepted documentation</span></> : <><span className="badge green">Saved checkpoint</span><span className="badge amber">Caller-reported, unverified</span><span className="small-meta">{formatDate(item.createdAt)} · coverage {item.coverage.status}{item.detailsTruncated ? ' · excerpt' : ''}</span>{item.citations.map((citation, index) => <span className="citation" key={`${citation.reference}-${index}`} title={citation.note ?? 'Caller-reported source; not independently verified'}><FileCode2 size={11}/>{citation.reference}<span className="badge amber">unverified</span></span>)}{item.omittedCitationCount > 0 && <span className="small-meta">+{item.omittedCitationCount} source references omitted</span>}</>}
          <button className="button secondary push-right" type="button" onClick={() => openSearchItem(item)}>Open <ChevronRight size={12}/></button>
        </div>
      </article>)}</div> : <section className="panel match-empty"><EmptyState title="No eligible matches">Try different words or choose a task to search its saved checkpoints.</EmptyState></section>}
      <p className="footer-note">{searchResults.limitations.join(' ')}</p>
    </>}
  </>;

  const resolveReview = async (reviewId: string, resolution: 'accept' | 'dismiss') => {
    if (!projectId) return;
    const rationale = reviewRationales[reviewId]?.trim();
    const reviewer = reviewerName.trim();
    if (!rationale || !reviewer) { setError('Add your name and a review rationale before resolving this item.'); return; }
    const requestedProjectId = projectId;
    const isCurrent = requestGate.current.begin('review-resolution');
    reviewAbort.current?.abort();
    const controller = new AbortController();
    reviewAbort.current = controller;
    setError(''); setLoading(true);
    try {
      await apiPost(`/projects/${encodeURIComponent(requestedProjectId)}/reviews`, { projectId: requestedProjectId, reviewId, resolution, rationale, reviewer }, controller.signal);
      if (!isCurrent() || projectId !== requestedProjectId) return;
      await refreshProject();
    } catch (cause) { if (isCurrent() && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not resolve this review item.'); }
    finally { if (isCurrent()) setLoading(false); if (reviewAbort.current === controller) reviewAbort.current = null; }
  };
  const submitChat = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectId || !chatQuestion.trim()) return;
    const requestedProjectId = projectId;
    const isCurrent = requestGate.current.begin('chat');
    const allowInference = chatConsent;
    chatAbort.current?.abort();
    const controller = new AbortController();
    chatAbort.current = controller;
    setChatConsent(false);
    setLoading(true); setError(''); setChatResult(null);
    try {
      const result = await apiPost<ChatResult>(`/projects/${encodeURIComponent(requestedProjectId)}/chat`, { projectId: requestedProjectId, query: chatQuestion.trim(), ...(chatTaskId ? { taskId: chatTaskId } : {}), allowInference }, controller.signal);
      if (isCurrent() && projectId === requestedProjectId && result.projectId === requestedProjectId) setChatResult(result);
    }
    catch (cause) { if (isCurrent() && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not search saved memories.'); }
    finally { if (chatAbort.current === controller) { chatAbort.current = null; if (isCurrent()) setLoading(false); } }
  };

  const renderActivity = () => <>
    <div className="heading-row"><div><div className="eyebrow">Saved job history</div><h1>Refresh activity</h1><p className="subtitle">Inspect refresh attempts and resolve ambiguous changes using the saved evidence.</p></div></div>
    {!knowledge || (!knowledge.jobs.length && !knowledge.reviews.length) ? <section className="panel"><EmptyState title="No refresh activity">Explicit refresh requests and review records will appear here.</EmptyState></section> : <div className="activity-list">
      {knowledge.jobCount > knowledge.jobs.length && <p className="small-meta">Showing the {knowledge.jobs.length} most recent of {knowledge.jobCount} refresh jobs.</p>}
      {knowledge.jobs.map((job) => <article className="activity-card" key={job.id}><div className="task-top"><div><div className="task-title">Refresh at {shortCommit(job.commitId)}</div><p className="small-meta zero-bottom">Job {job.id} · {formatDate(job.createdAt)}</p></div><span className={stateTone(job.status)}>{humanState(job.status)}</span></div>{job.error && <div className="callout space-top"><AlertCircle size={13}/><span>{job.error}</span></div>}<RefreshEvidence job={job}/></article>)}
      {knowledge.reviews.map((review) => <article className="activity-card" key={review.id}><div className="task-top"><div><div className="task-title">Review required</div><p className="small-meta zero-bottom">{review.reason}</p></div><span className={stateTone(review.resolution ? 'completed' : 'review-required')}>{review.resolution ?? 'open'}</span></div>
        <div className="task-meta"><span>Job {review.id}</span><span>Commit {shortCommit(review.commitId)}</span><span>{review.status}</span></div>
        <ReviewEvidence snapshotText={review.snapshot} proposalText={review.providerProposal}/>
        {review.resolution ? <p className="footer-note">{review.rationale} {review.reviewer ? `— ${review.reviewer}` : ''}</p> : <>
          <p className="footer-note">Review the saved source snapshot and proposed changes. A citation records its source and version; it does not prove the proposal is correct or current.</p>
          <label className="chat-label" htmlFor={`reviewer-${review.id}`}>Reviewer name</label>
          <input id={`reviewer-${review.id}`} className="chat-input" value={reviewerName} onChange={(event) => setReviewerName(event.target.value)} maxLength={120} autoComplete="name"/>
          <label className="chat-label" htmlFor={`review-${review.id}`}>Decision rationale</label>
          <textarea id={`review-${review.id}`} className="chat-input" value={reviewRationales[review.id] ?? ''} onChange={(event) => setReviewRationales((current) => ({ ...current, [review.id]: event.target.value }))} maxLength={1000} rows={3}/>
          <div className="review-actions"><button className="button" type="button" disabled={Boolean(project?.archivedAt) || loading || !reviewerName.trim() || !reviewRationales[review.id]?.trim()} onClick={() => void resolveReview(review.id, 'accept')}>Accept evidence</button><button className="button secondary" type="button" disabled={Boolean(project?.archivedAt) || loading || !reviewerName.trim() || !reviewRationales[review.id]?.trim()} onClick={() => void resolveReview(review.id, 'dismiss')}>Dismiss</button></div>
        </>}
      </article>)}
    </div>}
  </>;

  const renderChat = () => <>
    <div className="heading-row"><div><div className="eyebrow">Temporary · project scoped</div><h1>Memory chat</h1><p className="subtitle">Ask about saved project knowledge and task history. Chat searches stored records only; it never reads repository files or starts a refresh.</p></div></div>
    <section className="panel panel-pad">
      <form className="chat-form" onSubmit={(event) => void submitChat(event)}>
        <label className="chat-label" htmlFor="chat-task">Include task history</label><select id="chat-task" className="select" value={chatTaskId} onChange={(event) => setChatTaskId(event.target.value)}><option value="">Project knowledge only</option>{tasks.map((task) => <option key={task.id} value={task.id}>{task.objective}</option>)}</select>
        {taskPage?.hasMore && <button className="button secondary" type="button" onClick={() => void loadMoreTasks()}>Load more tasks</button>}
        <label className="chat-label" htmlFor="chat-question">Question</label><textarea id="chat-question" className="chat-input" value={chatQuestion} onChange={(event) => setChatQuestion(event.target.value)} maxLength={500} rows={3} placeholder="Ask about saved project knowledge…"/>
        <label className="consent-check"><input type="checkbox" checked={chatConsent} disabled={Boolean(project?.archivedAt)} onChange={(event) => setChatConsent(event.target.checked)}/><span>For this question only, send retrieved memory snippets to the configured Codex executor to synthesize an answer. Provider processing may send this data outside this machine.</span></label>
        <div className="review-actions"><button className="button" type="submit" disabled={loading || !chatQuestion.trim()}><Send size={13}/>{chatConsent ? 'Ask with one-time inference' : 'Search saved memories'}</button>{chatAbort.current && <button className="button secondary" type="button" onClick={() => chatAbort.current?.abort()}>Cancel question</button>}</div>
      </form>
    </section>
    {chatResult && <section className="panel panel-pad chat-response" aria-live="polite"><div className="eyebrow">{chatResult.answer ? 'Generated from saved memory' : 'Saved-memory matches'}</div>
      {chatResult.answer ? <><div className="article-body"><Markdown>{chatResult.answer.answer}</Markdown></div>{chatResult.answer.uncertainty && <div className="callout"><CircleHelp size={13}/><span>{chatResult.answer.uncertainty}</span></div>}
        {chatResult.answer.citedRecordIds.length > 0 && <div className="search-results">{chatResult.matches.filter((item) => chatResult.answer?.citedRecordIds.includes(item.id)).map((item) => <article className="result-card" key={item.id}>
          <div className="result-top"><h2 className="result-title">{item.kind === 'project-section' ? sectionTitle(item) : item.kind === 'source-observation' ? item.path : item.summary}</h2><span className="small-meta">{item.kind} · {item.id}</span></div>
          <p className="result-text">{item.kind === 'project-section' || item.kind === 'source-observation' ? item.markdown : item.detailsExcerpt}</p>
          <div className="toolbar">{item.kind === 'project-section' ? <>{(item.citations?.length ? item.citations : [item.citation]).map((source, index) => <Citation key={`${source.path}-${index}`} source={source}/>)}<span className={stateTone(item.verification)}>{humanState(item.verification)}</span><span className={stateTone(item.freshness)}>{humanState(item.freshness)}</span></> : item.kind === 'source-observation' ? <><Citation source={item.citation}/><span className="badge amber">Inventory observation · not accepted documentation</span></> : <><span className="badge amber">Caller-reported · unverified</span>{item.citations.map((citation, index) => <span className="citation" key={`${citation.reference}-${index}`}>{citation.reference}</span>)}</>}</div>
        </article>)}</div>}
      </> : <><p className="small-meta">{chatResult.message}</p>{chatResult.matches.length ? <div className="search-results">{chatResult.matches.map((item) => <article className="result-card" key={`${item.kind}-${item.id}`}>
        <div className="result-top"><h2 className="result-title">{item.kind === 'project-section' ? sectionTitle(item) : item.kind === 'source-observation' ? item.path : item.summary}</h2><span className="small-meta">{item.kind} · {item.id}</span></div>
        <p className="result-text">{item.kind === 'project-section' || item.kind === 'source-observation' ? item.markdown : item.detailsExcerpt}</p>
        <div className="toolbar">{item.kind === 'project-section' ? <>{(item.citations?.length ? item.citations : [item.citation]).map((source, index) => <Citation key={`${source.path}-${index}`} source={source}/>)}<span className={stateTone(item.verification)}>{humanState(item.verification)}</span><span className={stateTone(item.freshness)}>{humanState(item.freshness)}</span></> : item.kind === 'source-observation' ? <><Citation source={item.citation}/><span className="badge amber">Inventory observation · not accepted documentation</span></> : <><span className="badge amber">Caller-reported · unverified</span><span className="small-meta">Coverage {item.coverage.status} · {humanState(item.freshness)}</span>{item.citations.map((citation, index) => <span className="citation" key={`${citation.reference}-${index}`} title={citation.note ?? 'Caller-reported source; not independently verified'}><FileCode2 size={11}/>{citation.reference}<span className="badge amber">unverified</span></span>)}{item.omittedCitationCount > 0 && <span className="small-meta">+{item.omittedCitationCount} source references omitted</span>}</>}</div>
      </article>)}</div> : <EmptyState title="No matching saved memories">Try another query or refresh project knowledge explicitly.</EmptyState>}</>}
    </section>}
  </>;

  const body = view === 'overview' ? renderOverview() : view === 'knowledge' ? renderKnowledge() : view === 'tasks' ? renderTasks() : view === 'search' ? renderSearch() : view === 'chat' ? renderChat() : renderActivity();

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><Sparkles size={16}/></div><div><div className="brand-name">Memories</div><div className="brand-tagline">Project knowledge, kept close</div></div></div>
      <div><div className="project-label">Projects <button className="load-more-link" type="button" onClick={() => { resetProjectScope(''); setShowArchivedProjects((value) => !value); }}>{showArchivedProjects ? 'Active projects' : 'Archived'}</button></div><div className="project-list" role="list" aria-label={showArchivedProjects ? 'Archived projects' : 'Registered projects'}>{projects.map((item) => <button className="project-button" key={item.id} aria-current={item.id === projectId} type="button" onClick={() => chooseProject(item.id)} title={projectSubtitle(item)}><span className="project-dot"/><span>{item.name}{item.archivedAt ? ' · archived' : ''}</span></button>)}{projectPage?.hasMore && <button className="load-more-link" type="button" onClick={() => void loadMoreProjects()}>More projects · {projects.length} of {projectPage.total}</button>}</div><button className="load-more-link" type="button" disabled={loading} onClick={() => { setAddingProject((value) => !value); setRepositoryPreview(null); setRepositoryPath(''); setInitialRefresh(false); repositoryPreviewVersion.current += 1; setProjectNotice(''); }}>{addingProject ? 'Close add project' : 'Add project'}</button></div>
      {project && <nav aria-label="Project navigation" className="nav-list">{navigation.map(({ id, label, icon: Icon }) => <button className="nav-button" key={id} aria-current={view === id ? 'page' : undefined} type="button" onClick={() => setView(id)}><Icon size={14}/>{label}</button>)}</nav>}
      <div className="sidebar-spacer"/>
      <div className="local-note"><strong><LockKeyhole size={12} className="icon-align"/>Local to this machine</strong>Saved project knowledge and task history are read here. Search makes no model call.</div>
    </aside>
    <main className="main-column">
      <header className="topbar"><div className="breadcrumb"><span>Memories</span><ChevronRight size={12}/><strong>{project?.name ?? 'Local explorer'}</strong>{project?.archivedAt && <span className="badge amber">Archived · read only</span>}{view !== 'overview' && <><ChevronRight size={12}/><span>{navigation.find((item) => item.id === view)?.label}</span></>}</div><div className="toolbar">{project?.archivedAt ? <button className="button secondary" type="button" disabled={loading} onClick={() => void restoreSelectedProject()}>Restore project</button> : project && <><button className="button secondary" type="button" disabled={loading} onClick={() => void archiveSelectedProject()}>Archive project</button><button className="button secondary" type="button" disabled={loading} onClick={() => { setSettingsName(project.name); setSettingsPath(project.gitRoot ?? ''); setSettingsBranch(knowledge?.branch ?? ''); setSettingsPreview(null); setEditingSettings((value) => !value); }}>Project settings</button></>}<span className="local-badge"><HardDrive size={12}/>Local knowledge</span></div></header>
      <div className="content">
        {error && <div className="error-banner" role="alert"><AlertCircle size={14}/><span>{error}</span><button className="dismiss-error" type="button" aria-label="Dismiss error" onClick={() => setError('')}><X size={13}/></button></div>}
        {projectNotice && <div className="callout" role="status"><Check size={14}/><span>{projectNotice}</span><button className="dismiss-error" type="button" aria-label="Dismiss project status" onClick={() => setProjectNotice('')}><X size={13}/></button></div>}
        {editingSettings && project && <section className="panel panel-pad project-form-panel"><div className="panel-header"><div className="panel-title"><FolderKanban size={16}/><h2>Project settings</h2></div><button className="button secondary" type="button" disabled={loading} onClick={() => { settingsPreviewVersion.current += 1; setEditingSettings(false); setSettingsPreview(null); setLoading(false); }}>Cancel</button></div>
          {!settingsPreview ? <form className="chat-form" onSubmit={(event) => void previewSettings(event)}>
            <label className="chat-label" htmlFor="settings-name">Display name</label><input id="settings-name" className="chat-input" value={settingsName} disabled={loading} onChange={(event) => setSettingsName(event.target.value)} maxLength={160} required/>
            <label className="chat-label" htmlFor="settings-path">Repository location</label><input id="settings-path" className="chat-input" value={settingsPath} disabled={loading} onChange={(event) => setSettingsPath(event.target.value)} maxLength={2_000} placeholder="Local repository path"/>
            <label className="chat-label" htmlFor="settings-branch">Primary branch</label><input id="settings-branch" className="chat-input" value={settingsBranch} disabled={loading} onChange={(event) => setSettingsBranch(event.target.value)} maxLength={240} placeholder="Leave blank to keep current branch"/>
            <p className="small-meta">Changing repository location requires the same verifiable Git identity. Pending jobs must finish first. A root change clears active session associations and repository-source consent.</p>
            <button className="button" type="submit" disabled={loading || !settingsName.trim()}>Validate changes</button>
          </form> : <>
            <div className="callout"><HardDrive size={14}/><span>Validated repository root: <code>{settingsPreview.gitRoot ?? 'Not configured'}</code>{settingsPreview.branch ? ` · branch ${settingsPreview.branch}` : ' · no primary branch configured'}</span></div>
            {settingsPreview.identityStatus === 'legacy-unverified' && <div className="callout"><AlertCircle size={14}/><span>This legacy project has no recorded historic Git identity. The current and proposed repository identity is pinned for this confirmation, but this does not verify which repository was originally registered.</span></div>}
            {settingsPreview.activeJobs > 0 ? <div className="error-banner" role="alert">{settingsPreview.activeJobs} queued or running job(s) must finish or fail before settings can change.</div> : <>
              {settingsPreview.rootChanged && <div className="callout"><AlertCircle size={14}/><span>After confirmation, {settingsPreview.sessionAssociations} session association(s) will be invalidated and repository-source consent will be revoked. Checkpoints, history and project ID remain attached.</span></div>}
              <div className="review-actions"><button className="button" type="button" disabled={loading} onClick={() => void saveSettings()}>Confirm settings</button><button className="button secondary" type="button" onClick={() => setSettingsPreview(null)}>Edit settings</button></div>
            </>}
          </>}
        </section>}
        {addingProject && <section className="panel panel-pad project-form-panel"><div className="panel-header"><div className="panel-title"><FolderKanban size={16}/><h2>Add project</h2></div><button className="button secondary" type="button" disabled={loading} onClick={() => { repositoryPreviewVersion.current += 1; setAddingProject(false); setRepositoryPreview(null); setRepositoryPath(''); setInitialRefresh(false); setLoading(false); }}>Cancel</button></div>
          {!repositoryPreview ? <form className="chat-form" onSubmit={(event) => void previewRepository(event)}><label className="chat-label" htmlFor="repository-path">Local repository directory</label><input id="repository-path" className="chat-input" value={repositoryPath} disabled={loading} onChange={(event) => { repositoryPreviewVersion.current += 1; setRepositoryPath(event.target.value); setRepositoryPreview(null); setInitialRefresh(false); }} placeholder="/path/to/repository (nested paths are supported)" required/><p className="small-meta">Memories checks the Git root only. It does not scan files, fetch remotes, or call a model.</p><button className="button" type="submit" disabled={!repositoryPath.trim() || loading}>Check repository</button></form> : <>
            <div className="callout"><HardDrive size={14}/><span>Resolved repository root: <code>{repositoryPreview.gitRoot}</code></span></div>
            {repositoryPreview.conflictProjectId ? <div className="error-banner" role="alert">This repository is already registered as <strong>{repositoryPreview.conflictProjectId}</strong>. Select that project from the list.</div> : <form className="chat-form" onSubmit={(event) => void submitNewProject(event)}>
              <label className="chat-label" htmlFor="new-project-id">Project ID</label><input id="new-project-id" className="chat-input" value={newProjectId} onChange={(event) => setNewProjectId(event.target.value)} maxLength={120} required/>
              <label className="chat-label" htmlFor="new-project-name">Display name</label><input id="new-project-name" className="chat-input" value={newProjectName} onChange={(event) => setNewProjectName(event.target.value)} maxLength={160} required/>
              <label className="chat-label" htmlFor="new-project-branch">Local primary branch (optional)</label><input id="new-project-branch" className="chat-input" value={newProjectBranch} onChange={(event) => setNewProjectBranch(event.target.value)} maxLength={240} placeholder="No unambiguous suggestion"/>
              {repositoryPreview.suggestedBranch ? <p className="small-meta">Suggested from the local origin/HEAD symbolic ref. Confirm this is the intended primary branch.</p> : <p className="small-meta">No unambiguous local origin/HEAD was found. Leave blank to add the project without configuring a branch.</p>}
              <label className="consent-check"><input type="checkbox" checked={initialRefresh} onChange={(event) => setInitialRefresh(event.target.checked)} disabled={!newProjectBranch.trim()}/><span>After adding, optionally queue one local-only refresh. It reads committed Git evidence and makes no model call.</span></label>
              <div className="review-actions"><button className="button" type="submit" disabled={loading}>Confirm and add project</button><button className="button secondary" type="button" disabled={loading} onClick={() => { repositoryPreviewVersion.current += 1; setRepositoryPreview(null); setRepositoryPath(''); setInitialRefresh(false); }}>Change directory</button></div>
            </form>}
          </>}
        </section>}
        {project?.archivedAt && <div className="callout"><LockKeyhole size={14}/><span>This project is archived. You can inspect its saved history; restore it before starting or changing project work.</span></div>}
        {loading && !project ? <div className="panel loading">Connecting to your local Memories data…</div> : projects.length === 0 && !loading ? <section className="panel"><EmptyState title={showArchivedProjects ? 'No archived projects' : 'No registered projects'}>{showArchivedProjects ? 'Archived projects will appear here.' : <>Add a local repository here, or run <code>memories register-project</code> in a terminal. <button className="button" type="button" onClick={() => setAddingProject(true)}>Add project</button></>}</EmptyState></section> : !project ? <div className="loading">Loading project…</div> : body}
      </div>
    </main>
  </div>;
}

type ProjectPreview = { gitRoot: string; identity: string; name: string; suggestedId: string; suggestedBranch: string | null; conflictProjectId: string | null };
type ProjectUpdatePreview = { projectId: string; gitRoot: string | null; branch: string | null; rootChanged: boolean; identity: string | null; identityStatus: 'verified' | 'legacy-unverified'; expectedRevision: string; activeJobs: number; sessionAssociations: number; providerSourceConsentWillBeRevoked: boolean };
