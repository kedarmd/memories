import { z } from 'zod';

const id = z.string().trim().min(1).max(200);
export const projectScope = z.object({ projectId: id }).strict();
export const configurePrimary = projectScope.extend({ branch: z.string().min(1).max(240) });
export const refreshScope = projectScope.extend({ jobId: id });
export const inspectRefresh = refreshScope.extend({ offset: z.number().int().min(0).max(240).optional() });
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
});

export type GitCitation = { commit: string; path: string; blob: string };
export type KnowledgeSection = {
  id: string;
  category: 'architecture' | 'modules' | 'conventions' | 'integrations' | 'business';
  markdown: string;
  citation: GitCitation;
  verification: 'git-tree';
};
export type GitSnapshot = {
  commit: string;
  base: string | null;
  mode: 'initial' | 'incremental' | 'fallback' | 'unchanged';
  coverage: 'complete' | 'partial';
  notes: string[];
  sections: KnowledgeSection[];
};
