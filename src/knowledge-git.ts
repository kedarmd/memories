import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { GitCitation, GitSnapshot, KnowledgeSection } from './knowledge-contracts.ts';

const oidPattern = '(?:[a-f0-9]{40}|[a-f0-9]{64})';
const oid = new RegExp(`^${oidPattern}$`, 'u');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const maxSections = 5_000;
const maxSourceBytes = 1_500_000;
const maxBlobBytes = 96_000;

class GitReadError extends Error {
  readonly signal: NodeJS.Signals | null;

  constructor(command: string, signal: NodeJS.Signals | null) {
    super(`Git ${command} could not read bounded local evidence. Check that the repository and required objects exist locally.`);
    this.signal = signal;
  }
}

function git(root: string, args: string[], input?: string): Promise<Buffer> {
  // Start with a narrow environment so caller-supplied Git directory, object and
  // configuration overrides cannot select a different repository or enable transport.
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_LAZY_FETCH: '1',
    GIT_GRAFT_FILE: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
  return new Promise((resolveOutput, reject) => {
    const child = execFile('git', [
      '--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.commitGraph=false', ...args,
    ], { cwd: root, env, encoding: 'buffer', timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 2_000_000 }, (error, output) => {
      if (error) reject(new GitReadError(args[0]!, error.signal ?? null));
      else resolveOutput(output);
    });
    child.stdin?.on('error', () => { /* Process outcome is handled by execFile. */ });
    child.stdin?.end(input);
  });
}

async function registeredRoot(root: string): Promise<string> {
  const real = await realpath(root);
  const [top, prefix] = await Promise.all([
    git(real, ['rev-parse', '--show-toplevel']),
    git(real, ['rev-parse', '--show-prefix']),
  ]);
  if (resolve(utf8.decode(top).replace(/\r?\n$/u, '')) !== real || utf8.decode(prefix).trim()) {
    throw new Error('Registered path is not the Git worktree root');
  }
  return real;
}

async function requireCommit(root: string, commit: string): Promise<void> {
  if (!oid.test(commit) || utf8.decode(await git(root, ['cat-file', '-t', commit])).trim() !== 'commit') {
    throw new Error('Pinned primary reference must name a local Git commit');
  }
}

export async function pinPrimary(root: string, branch: string): Promise<string> {
  const ref = branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`;
  if (!branch || (branch.startsWith('refs/') && !branch.startsWith('refs/heads/'))) {
    throw new Error('Select an explicit local branch under refs/heads');
  }
  const real = await registeredRoot(root);
  await git(real, ['check-ref-format', ref]);
  let commit: string;
  try {
    commit = utf8.decode(await git(real, ['show-ref', '--verify', '--hash', ref])).trim();
  } catch {
    throw new Error('Configured local primary branch is unavailable. Select an existing refs/heads branch.');
  }
  await requireCommit(real, commit);
  return commit;
}

type Entry = { path: string; mode: string; blob: string };
type Inventory = { changed: Entry[]; removed: string[] };

function records(output: Buffer): string[] {
  if (output.length === 0) return [];
  if (output[output.length - 1] !== 0) throw new Error('Unterminated Git evidence record');
  return utf8.decode(output.subarray(0, -1)).split('\0');
}

function treeEntries(output: Buffer): Entry[] {
  return records(output).map((row) => {
    const tab = row.indexOf('\t');
    const [mode, type, blob] = row.slice(0, tab).split(' ');
    if (tab === -1 || !mode || !type || !blob || !oid.test(blob)) throw new Error('Invalid Git tree evidence');
    return { path: row.slice(tab + 1), mode, blob };
  });
}

async function fullInventory(root: string, commit: string): Promise<Inventory> {
  const output = await git(root, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  return { changed: treeEntries(output), removed: [] };
}

async function scopedInventory(root: string, commit: string, paths: string[]): Promise<Inventory> {
  const output = await git(root, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', commit, '--', ...paths]);
  const selected = new Set(paths);
  return { changed: treeEntries(output).filter(({ path }) => selected.has(path)), removed: [] };
}

async function incrementalInventory(root: string, base: string, commit: string): Promise<Inventory> {
  const output = await git(root, [
    'diff-tree', '--raw', '-r', '-z', '--no-commit-id', '--no-renames',
    '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--abbrev=64', base, commit,
  ]);
  const rows = records(output);
  const changed: Entry[] = [];
  const removed: string[] = [];
  const header = new RegExp(`^:[0-7]{6} ([0-7]{6}) ${oidPattern} (${oidPattern}) [ADMT]$`, 'u');
  for (let i = 0; i < rows.length; i += 2) {
    const fields = header.exec(rows[i]!);
    const path = rows[i + 1];
    if (!fields || !path) throw new Error('Invalid Git diff evidence');
    const mode = fields[1]!;
    const blob = fields[2]!;
    if (mode === '000000') removed.push(path);
    else changed.push({ path, mode, blob });
  }
  return { changed, removed };
}

function categoryOf(path: string): KnowledgeSection['category'] | undefined {
  if (/(?:^|\/)(?:node_modules|vendor|dist|coverage|fixtures|\.git)(?:\/|$)/iu.test(path)) return;
  if (/(?:^|\/)(?:README|ARCHITECTURE|DESIGN)(?:\.[^/]*)?$/iu.test(path)) return 'architecture';
  if (/(?:^|\/)(?:CONTRIBUTING|ENGINEERING_PRINCIPLES|AGENTS|\.editorconfig|tsconfig(?:\.[^/]+)?)(?:\.[^/]*)?$/iu.test(path)) return 'conventions';
  if (/^(?:\.github\/workflows\/|adapters\/|integrations\/)|(?:^|\/)(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/u.test(path)) return 'integrations';
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cs|rb|php|sql|md|mdx)$/iu.test(path)) {
    if (/(?:^|\/)(?:domain|business|billing|payments|orders|policy|policies)(?:\/|[._-])/iu.test(path)) return 'business';
    if (/\.(?:md|mdx)$/iu.test(path) && !path.startsWith('docs/')) return;
    return 'modules';
  }
}

function escaped(value: string): string {
  return value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/[&<>"'()[\]!*#_`\\]/gu, (char) => `&#${char.codePointAt(0)};`);
}

function packageObservations(source: string): string[] {
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { return []; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const manifest = value as Record<string, unknown>;
  return ['scripts', 'dependencies', 'devDependencies'].flatMap((field) => {
    const names = manifest[field];
    if (!names || typeof names !== 'object' || Array.isArray(names)) return [];
    const listed = Object.keys(names).filter((name) => /^[@A-Za-z0-9/_.:-]{1,80}$/u.test(name)).slice(0, 10);
    return listed.length ? [`- Declared ${field} keys · ${listed.map(escaped).join(', ')}`] : [];
  });
}

function observations(path: string, source: string): string[] {
  if (/(?:^|\/)package\.json$/u.test(path)) return packageObservations(source);
  const results: string[] = [];
  const headings = /\.(?:md|mdx)$/iu.test(path);
  const declaration = /^\s*(?:export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s+|(?:async\s+)?def\s+|pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+|func\s+)([A-Za-z_][\w$]*)/u;
  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    const label = (headings ? /^#{1,4}\s+([^#]{1,100})$/u : declaration).exec(line)?.[1];
    if (label && !/(?:secret|token|password|credential|api.key)\s*[:=]/iu.test(label)) {
      const words = headings ? label : label.replace(/([a-z\d])([A-Z])/gu, '$1 $2').replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2').replace(/_/gu, ' ');
      const vocabulary = words === label ? '' : ` · ${escaped(words.toLowerCase())}`;
      results.push(`- ${escaped(label.trim())}${vocabulary} (line ${index + 1})`);
      if (results.length === 6) break;
    }
  }
  return results;
}

function batchRequest(blobs: string[]): string {
  return `${blobs.join('\n')}\n`;
}

async function requireBlobs(root: string, blobs: string[]): Promise<Array<{ blob: string; bytes: number }>> {
  if (!blobs.length) return [];
  const hashes = [...new Set(blobs)];
  if (!hashes.every((hash) => oid.test(hash))) throw new Error('Invalid persisted Git source evidence');
  const metadata = utf8.decode(await git(root, ['cat-file', '--batch-check'], batchRequest(hashes))).trimEnd().split('\n');
  return hashes.map((blob, index) => {
    const fields = new RegExp(`^${blob} blob ([0-9]+)$`, 'u').exec(metadata[index] ?? '');
    if (!fields) throw new Error('Required source blob is unavailable locally');
    return { blob, bytes: Number(fields[1]) };
  });
}

async function sourceContents(root: string, entries: Entry[]): Promise<Map<string, string>> {
  const metadata = await requireBlobs(root, entries.map(({ blob }) => blob));
  let total = 0;
  const selected: Array<{ blob: string; bytes: number }> = [];
  for (const { blob, bytes } of metadata) {
    if (bytes <= maxBlobBytes && total + bytes <= maxSourceBytes) {
      total += bytes;
      selected.push({ blob, bytes });
    }
  }
  if (!selected.length) return new Map();
  const output = await git(root, ['cat-file', '--batch'], batchRequest(selected.map(({ blob }) => blob)));
  const sources = new Map<string, string>();
  let offset = 0;
  for (const { blob, bytes } of selected) {
    const header = Buffer.from(`${blob} blob ${bytes}\n`);
    const start = offset + header.length;
    const end = start + bytes;
    if (!output.subarray(offset, start).equals(header) || output[end] !== 10) throw new Error('Malformed Git source evidence');
    const content = output.subarray(start, end);
    if (!content.includes(0)) {
      try { sources.set(blob, utf8.decode(content)); }
      catch { /* Invalid UTF-8 is outside the bounded text-analysis coverage. */ }
    }
    offset = end + 1;
  }
  if (offset !== output.length) throw new Error('Unexpected bytes in Git source evidence');
  return sources;
}

export async function analyzeGit(root: string, commit: string, previous: GitSnapshot | null, sourceScope?: string[]): Promise<GitSnapshot> {
  const real = await registeredRoot(root);
  await requireCommit(real, commit);
  if (!sourceScope && previous?.coverage === 'complete' && previous.commit === commit) {
    await requireBlobs(real, previous.sections.map(({ citation }) => citation.blob));
    return { ...previous, base: commit, mode: 'unchanged' };
  }
  let mode: GitSnapshot['mode'] = previous ? 'fallback' : 'initial';
  let inventory: Inventory | undefined;
  const notes = ['Coverage refers to a bounded inventory of supported paths and lexical source observations. It does not verify runtime behavior.'];
  if (sourceScope) {
    inventory = await scopedInventory(real, commit, sourceScope);
    mode = 'initial';
  } else if (previous?.coverage === 'complete' && oid.test(previous.commit)) {
    try {
      await git(real, ['merge-base', '--is-ancestor', previous.commit, commit]);
      inventory = await incrementalInventory(real, previous.commit, commit);
      mode = 'incremental';
    } catch (error) {
      if (!(error instanceof GitReadError) || error.signal) throw error;
      notes.push('Ancestry or the incremental diff could not be established. Rebuilt from the pinned tree.');
    }
  }
  inventory ??= await fullInventory(real, commit);
  if (sourceScope) {
    const scope = new Set(sourceScope);
    inventory.changed = inventory.changed.filter(({ path }) => scope.has(path));
    inventory.removed = inventory.removed.filter((path) => scope.has(path));
  }
  const sections = new Map<string, KnowledgeSection>();
  if (mode === 'incremental') {
    const affected = new Set([...inventory.removed, ...inventory.changed.map(({ path }) => path)]);
    for (const section of previous!.sections) {
      if (!affected.has(section.citation.path)) {
        sections.set(section.citation.path, { ...section, citation: { ...section.citation, commit } });
      }
    }
    await requireBlobs(real, [...sections.values()].map(({ citation }) => citation.blob));
  }
  const supported = inventory.changed.flatMap((entry) => {
    const category = categoryOf(entry.path);
    return category ? [{ ...entry, category }] : [];
  });
  let coverage: GitSnapshot['coverage'] = 'complete';
  if (sourceScope && sourceScope.some((path) => !supported.some((entry) => entry.path === path))) {
    coverage = 'partial';
    notes.push('Some explicitly selected paths are absent, unsupported, or outside the bounded regular-file inventory.');
  }
  const eligible = supported.filter(({ mode, path }) => (mode === '100644' || mode === '100755') && Buffer.byteLength(path) <= 300);
  const chosen = eligible.slice(0, Math.max(0, maxSections - sections.size));
  const sources = await sourceContents(real, chosen);
  if (!sourceScope && chosen.length !== supported.length) {
    coverage = 'partial';
    notes.push('Supported paths exceeded inventory limits or included paths or object modes outside the regular-file scope.');
  }
  if (chosen.some(({ blob }) => !sources.has(blob))) notes.push('Some source observations were omitted because text exceeded local byte limits or was non-text; path inventory remains available.');
  if (sourceScope) {
    coverage = 'partial';
    notes.push('Analysis is limited to the explicitly selected source paths. It does not describe the whole repository.');
  }
  for (const { path, blob, category } of chosen) {
    const source = sources.get(blob);
    const lines = source === undefined ? [] : observations(path, source);
    const markdown = [
      `### ${escaped(path)}`,
      ...(lines.length ? ['', ...lines] : []),
    ].join('\n');
    sections.set(path, {
      id: `section_${createHash('sha256').update(path).digest('hex').slice(0, 24)}`,
      category,
      verification: 'git-tree',
      markdown,
      citation: { path, blob, commit },
    });
  }
  return {
    commit,
    base: previous?.commit ?? null,
    mode,
    coverage,
    notes,
    sections: [...sections.values()].sort((a, b) => a.citation.path < b.citation.path ? -1 : a.citation.path > b.citation.path ? 1 : 0),
  };
}

const MAX_PROVIDER_PATHS = 16;

function providerSourcePath(path: string): boolean {
  if (!categoryOf(path) || Buffer.byteLength(path) > 300 || !/^[a-zA-Z0-9_. /-]+$/u.test(path)) return false;
  const visiblePath = path.replace(/^\.github\/workflows\//u, '').replace(/^\.editorconfig$/u, 'editorconfig');
  return visiblePath.split('/').every((part) => part && !part.startsWith('.') &&
    !/(?:secret|credential|passwd|password|private[-_]?key|token(?:s|[._-]|$))/iu.test(part)) &&
    !/\.(?:pem|key|pfx|p12|jks|keystore)$/iu.test(path);
}

export async function readProviderSources(root: string, commit: string, paths: GitCitation[], redact: (text: string) => string):
Promise<{ sources: Array<{ path: string; blob: string; text: string }>; omissions: string[] }> {
  const real = await registeredRoot(root);
  await requireCommit(real, commit);
  const unique = [...new Map(paths.map((citation) => [citation.path, citation])).values()];
  if (unique.some((citation) => citation.commit !== commit || !oid.test(citation.blob))) {
    throw new Error('Provider source selection does not match the pinned commit');
  }
  const eligible = unique.filter(({ path }) => providerSourcePath(path) && redact(path) === path);
  const chosen = eligible.slice(0, MAX_PROVIDER_PATHS);
  const omissions: string[] = [];
  if (eligible.length !== unique.length) omissions.push('Source paths outside the provider allowlist were omitted.');
  if (chosen.length !== eligible.length) omissions.push('The provider source file limit was reached.');
  if (!chosen.length) return { sources: [], omissions };
  const tree = treeEntries(await git(real, [
    '--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', commit, '--', ...chosen.map(({ path }) => path),
  ]));
  const entriesByPath = new Map(tree.map((entry) => [entry.path, entry]));
  const entries = chosen.map(({ path, blob }) => {
    const entry = entriesByPath.get(path);
    if (!entry || entry.blob !== blob || (entry.mode !== '100644' && entry.mode !== '100755')) {
      throw new Error('Provider source is not a matching regular file in the pinned Git tree');
    }
    return entry;
  });
  const contents = await sourceContents(real, entries);
  const sources = entries.flatMap(({ path, blob }) => {
    const text = contents.get(blob);
    if (text === undefined || /-----BEGIN [^-\r\n]*PRIVATE KEY-----/iu.test(text)) return [];
    return [{ path, blob, text }];
  });
  if (sources.length !== chosen.length) omissions.push('Unavailable, oversized, non-text, or private-key source was omitted.');
  return { sources, omissions };
}
