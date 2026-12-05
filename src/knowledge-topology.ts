import { createHash } from 'node:crypto';

export type AnalysisGroup = { id: string; paths: string[] };

const projectContextNames = new Set(['README.MD', 'AGENTS.MD', 'CONTRIBUTING.MD', 'ARCHITECTURE.MD', 'DESIGN.MD']);

/** Group paths using repository boundaries only; group IDs are internal and never become document titles. */
export function deriveAnalysisGroups(paths: string[]): AnalysisGroup[] {
  const unique = [...new Set(paths)].sort();
  const groups = new Map<string, string[]>();
  for (const path of unique) {
    let key: string;
    if (projectContextNames.has(path.split('/').at(-1)!.toUpperCase())) key = 'project-context';
    else if (/^(?:README|ARCHITECTURE|DESIGN|CONTRIBUTING)(?:\.[^/]*)?$/iu.test(path)) key = 'project-context';
    else if (/^docs\//u.test(path)) key = 'project-docs';
    else {
      const parts = path.split('/');
      key = parts.length === 1 ? 'repository-root' : `area:${parts.slice(0, 2).join('/')}`;
    }
    const members = groups.get(key) ?? [];
    members.push(path);
    groups.set(key, members);
  }
  const rank = (key: string) => key === 'project-context' ? 0 : key.startsWith('area:') ? 1 : key === 'repository-root' ? 2 : 3;
  return [...groups].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)).map(([key, members]) => ({
    id: `group_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`,
    paths: members,
  }));
}

/** Pick a bounded, stable set of unprocessed source paths while keeping a request centered on a few analysis groups. */
export function nextAnalysisBatch(groups: AnalysisGroup[], alreadyProvided: Set<string>, maxGroups = 4, maxPaths = 16): AnalysisGroup[] {
  const result: AnalysisGroup[] = [];
  let count = 0;
  for (const group of groups) {
    const paths = group.paths.filter((path) => !alreadyProvided.has(path));
    if (!paths.length) continue;
    if (result.length >= maxGroups || count >= maxPaths) break;
    const selected = paths.slice(0, maxPaths - count);
    result.push({ ...group, paths: selected });
    count += selected.length;
  }
  return result;
}
