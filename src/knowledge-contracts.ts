import { z } from 'zod';
import type { AnalysisGroup } from './knowledge-topology.ts';

const id = z.string().trim().min(1).max(200);
export const projectScope = z.object({ projectId: id }).strict();
export const configurePrimary = projectScope.extend({ branch: z.string().min(1).max(240) });
export const refreshScope = projectScope.extend({ jobId: id });
export const inspectRefresh = refreshScope.extend({ offset: z.number().int().min(0).max(5_000).optional() });
export const knowledgeInspect = projectScope.extend({ sectionId: id.optional() });
export const knowledgeSearch = projectScope.extend({
  query: z.string().trim().min(1).max(500),
  taskId: id.optional(),
  history: z.boolean().optional(),
});
export const resolveKnowledgeReview = projectScope.extend({
  reviewId: id,
  resolution: z.enum(['dismiss', 'accept']),
  rationale: z.string().trim().min(1).max(1000),
  reviewer: z.string().trim().min(1).max(120).optional(),
});

export type GitCitation = { commit: string; path: string; blob: string };
export type KnowledgeSection = {
  id: string;
  category: 'architecture' | 'modules' | 'conventions' | 'integrations' | 'business';
  markdown: string;
  citation: GitCitation;
  verification: 'git-tree';
};
export type KnowledgeInventoryEntry = {
  path: string;
  category: KnowledgeSection['category'];
  markdown: string;
  citation: GitCitation;
};
export type GitSnapshot = {
  commit: string;
  base: string | null;
  mode: 'initial' | 'incremental' | 'fallback' | 'unchanged';
  coverage: 'complete' | 'partial';
  notes: string[];
  sections: KnowledgeSection[];
};

export const requestRefresh = projectScope.extend({
  mode: z.enum(['local', 'provider']).optional(),
  paths: z.array(z.string().trim().min(1).max(300)).min(1).max(240).optional(),
}).refine(({ paths }) => !paths || new Set(paths).size === paths.length, 'Refresh paths must be unique')
  .refine(({ paths, mode }) => !paths || mode === 'provider', 'Explicit source paths require provider mode');

export const configureRefreshProvider = projectScope.extend({
  provider: z.literal('codex-cli'),
  model: z.string().trim().min(1).max(160).optional(),
  consentCategories: z.union([
    z.tuple([z.literal('pinned-repository-source')]),
    z.tuple([z.literal('pinned-repository-source'), z.literal('historical-decision-proposals')]),
  ]),
});

export const refreshCitation = z.object({
  path: z.string().min(1).max(300),
  blob: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
}).strict();

export const refreshProposal = z.object({
  status: z.literal('proposed-unverified'),
  sections: z.array(z.object({
    documentKey: z.string().trim().min(1).max(120).regex(/^[a-z0-9][a-z0-9._-]*$/u),
    parentKey: z.string().trim().min(1).max(120).regex(/^[a-z0-9][a-z0-9._-]*$/u).nullable(),
    title: z.string().trim().min(1).max(120),
    category: z.enum(['architecture', 'modules', 'conventions', 'integrations', 'business']),
    markdown: z.string().trim().min(1).max(1600),
    citations: z.array(refreshCitation).min(1).max(5),
  }).strict()).max(12),
  observations: z.array(z.object({
    proposalId: id,
    explanation: z.string().trim().min(1).max(1000),
    citations: z.array(refreshCitation).min(1).max(5),
  }).strict()).max(10),
  uncertainties: z.array(z.string().trim().min(1).max(500)).max(10),
}).strict();

export type RefreshProposal = z.infer<typeof refreshProposal>;
export type KnowledgeDocument = {
  id: string;
  documentKey: string;
  parentId: string | null;
  title: string;
  category: KnowledgeSection['category'];
  markdown: string;
  citation: GitCitation;
  citations?: Array<GitCitation & { startLine: number; endLine: number }>;
  sourcePaths: string[];
  verification: 'human-review' | 'unknown';
};
export type RefreshSource = { path: string; blob: string; startLine: number; endLine: number; text: string };
export type RefreshEvidence = {
  commit: string;
  sources: RefreshSource[];
  omissions: string[];
};
export type RefreshProviderWork = {
  jobId: string;
  attemptId: string;
  projectId: string;
  commit: string;
  root: string;
  model: string;
  consentVersion: string;
  paths: GitCitation[];
  analysisGroups?: AnalysisGroup[];
  inventoryFileCount?: number;
  analysisGroupCount?: number;
  decisions: Array<{ proposalId: string; paths: string[]; text?: string }>;
  existingDocuments?: Array<Pick<KnowledgeDocument, 'documentKey' | 'parentId' | 'title' | 'category' | 'markdown' | 'sourcePaths'> & { revisionHash: string }>;
};
