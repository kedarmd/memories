import {
  chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { applyEdits, createScanner, findNodeAtLocation, getNodeValue, modify, parseTree, SyntaxKind } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';

const repo = resolve(import.meta.dirname, '..');
const launcher = join(repo, 'bin/memories');
const captureEntrypoint = import.meta.url.endsWith('.ts') ? join(repo, 'src/capture.ts') : join(repo, 'dist/capture.js');
const skills = ['memories-start', 'memories-save', 'memories-compact', 'memories-resume', 'memories-refresh'];
const objectSchema = z.record(z.string(), z.unknown());
const jsonOptions = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
const usage = 'Usage: memories install|disable [codex|opencode|all] [--capture] [--data-dir DIR] [--apply]\n'
  + '       memories uninstall [--data-dir DIR] [--apply]\n'
  + 'Preview by default. Install with --capture to enable lifecycle adapters. Disable with --capture to remove adapters only.';

type Snapshot = { kind: 'file' | 'link'; value: string; mode: number; uid: number; gid: number; identity: string };
type Change = { path: string; before: Snapshot | undefined; after: Pick<Snapshot, 'kind' | 'value'> | undefined };

function snapshot(path: string): Snapshot | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    const identity = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
    const mode = Number(stat.mode & 0o7777n);
    const ownership = { uid: Number(stat.uid), gid: Number(stat.gid) };
    if (stat.isSymbolicLink()) return { kind: 'link', value: readlinkSync(path), identity, mode, ...ownership };
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error(`Unsupported existing path: ${path}`);
    const bytes = readFileSync(path);
    const value = bytes.toString('utf8');
    if (!bytes.equals(Buffer.from(value))) throw new Error(`Expected UTF-8 text: ${path}`);
    return { kind: 'file', value, mode, identity, ...ownership };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function checkParents(path: string): void {
  for (let parent = dirname(path); parent !== '/'; parent = dirname(parent)) {
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Unsafe parent directory: ${parent}`);
  }
}

// Only the explicitly selected harness root may be reached through symlinks.
// Resolve its nearest existing ancestor once, retaining a missing suffix for a
// fresh installation. All managed descendants still use checkParents/snapshot.
function canonicalConfigRoot(path: string): string {
  let ancestor = path;
  const suffix: string[] = [];
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    if (ancestor === '/') throw new Error(`Missing configuration ancestor: ${path}`);
    const parent = dirname(ancestor);
    suffix.unshift(ancestor.slice(parent === '/' ? 1 : parent.length + 1));
    ancestor = parent;
  }
  let canonical: string;
  try { canonical = realpathSync(ancestor); }
  catch { throw new Error(`Unable to resolve configuration directory: ${ancestor}`); }
  const stat = lstatSync(canonical);
  if (!stat.isDirectory()) throw new Error(`Unsafe configuration directory: ${ancestor}`);
  if (canonical !== ancestor && (canonical === '/' ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022) !== 0)) {
    throw new Error(`Symlinked configuration directory must resolve to a current-user-owned directory not writable by group or others: ${canonical}`);
  }
  return join(canonical, ...suffix);
}

function file(path: string): string | undefined {
  checkParents(path);
  const entry = snapshot(path);
  if (entry && entry.kind !== 'file') throw new Error(`Expected a regular file: ${path}`);
  return entry?.value;
}

function jsonDocument(path: string, content: string) {
  const errors: Parameters<typeof parseTree>[1] = [];
  const tree = parseTree(content, errors, { allowTrailingComma: true });
  if (!tree || errors.length || tree.type !== 'object') throw new Error(`Invalid JSON/JSONC object: ${path}`);
  // JSONC allows repeated property names. Reject ambiguous edits instead of replacing a hidden entry.
  const visit = (node: typeof tree): void => {
    if (node.type === 'object') {
      const names = node.children?.map(property => property.children?.[0]?.value) ?? [];
      if (names.length !== new Set(names).size) throw new Error(`Duplicate JSON property: ${path}`);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return tree;
}

function objectAt(content: string, path: string, keys: string[]) {
  const node = findNodeAtLocation(jsonDocument(path, content), keys);
  return node ? JSON.parse(JSON.stringify(getNodeValue(node))) as unknown : undefined;
}

function removeJsonEntry(content: string, path: string, keys: (string | number)[]): string {
  const value = findNodeAtLocation(jsonDocument(path, content), keys);
  const entry = value?.parent?.type === 'property' ? value.parent : value;
  const siblings = entry?.parent?.children;
  if (!entry || !siblings) throw new Error(`Missing managed JSON entry: ${path}`);

  const end = entry.offset + entry.length;
  const scanner = createScanner(content, true);
  scanner.setPosition(end);
  const commaAfter = scanner.scan() === SyntaxKind.CommaToken;
  const previous = siblings[siblings.indexOf(entry) - 1];
  if (!commaAfter && previous) {
    scanner.setPosition(previous.offset + previous.length);
    if (scanner.scan() !== SyntaxKind.CommaToken) throw new Error(`Missing JSON separator: ${path}`);
  }
  if (commaAfter || previous) {
    const comma = scanner.getTokenOffset();
    return commaAfter
      ? content.slice(0, entry.offset) + content.slice(end, comma) + content.slice(comma + 1)
      : content.slice(0, comma) + content.slice(comma + 1, entry.offset) + content.slice(end);
  }
  return content.slice(0, entry.offset) + content.slice(end);
}

const assetMarker = /\n(?:<!-- memories-managed: ([a-f0-9]{64}) -->|\/\/ memories-managed: ([a-f0-9]{64}))\n$/;
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const shellWord = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

function installer(args: string[]): void {
  const operation = args.shift();
  if (process.platform !== 'linux') throw new Error('The installer supports Linux.');
  if (args.includes('--help')) { console.log(usage); return; }
  if (operation !== 'install' && operation !== 'disable' && operation !== 'uninstall') throw new Error(usage);
  const target = z.enum(['all', 'codex', 'opencode']).parse(args[0] && !args[0].startsWith('--') ? args.shift() : 'all');
  let apply = false;
  let capture = false;
  let dataOverride: string | undefined;
  while (args.length) {
    const option = args.shift();
    if (option === '--apply' && !apply) apply = true;
    else if (option === '--capture' && !capture) capture = true;
    else if (option === '--data-dir' && !dataOverride && args[0] && !args[0].startsWith('--')) dataOverride = args.shift();
    else throw new Error(usage);
  }
  if (operation === 'uninstall' && (target !== 'all' || capture)) throw new Error(usage);
  const installing = operation === 'install';
  const adaptersOnly = operation === 'disable' && capture;
  const home = resolve(process.env.HOME || homedir());
  const dataBase = process.env.XDG_DATA_HOME || join(home, '.local/share');
  const codexPath = resolve(process.env.CODEX_HOME || join(home, '.codex'));
  const opencodePath = resolve(process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode'));
  const codex = target === 'opencode' ? codexPath : canonicalConfigRoot(codexPath);
  const opencode = target === 'codex' ? opencodePath : canonicalConfigRoot(opencodePath);
  const bin = join(home, '.local/bin/memories');
  const statePath = join(home, '.local/bin/memories-install.json');
  const stateText = file(statePath);
  const configRootsSchema = z.object({ codex: z.string().min(1).optional(), opencode: z.string().min(1).optional() }).strict();
  type ConfigRoots = z.infer<typeof configRootsSchema>;
  let previous: { dataDir: string; owned: string[]; configRoots: ConfigRoots } | undefined;
  if (stateText) {
    try {
      const value = JSON.parse(stateText) as { dataDir?: unknown; owned?: unknown; configRoots?: unknown };
      if (typeof value.dataDir !== 'string' || !Array.isArray(value.owned) || !value.owned.every(item => typeof item === 'string')) throw new Error();
      previous = { dataDir: value.dataDir, owned: value.owned, configRoots: configRootsSchema.parse(value.configRoots ?? {}) };
    } catch { throw new Error('Invalid Memories installer state file.'); }
  }
  const configRoots: ConfigRoots = { ...previous?.configRoots };
  for (const [harness, root] of [['codex', codex], ['opencode', opencode]] as const) {
    if (target !== 'all' && target !== harness) continue;
    if (configRoots[harness] && configRoots[harness] !== root) {
      throw new Error(`Configuration directory changed for ${harness}; restore the original directory (${configRoots[harness]}) or select it explicitly before changing the installation.`);
    }
    if (installing) configRoots[harness] = root;
  }
  const owned = new Set(previous?.owned ?? []);
  const requestedData = resolve(dataOverride || process.env.MEMORIES_DATA_DIR || previous?.dataDir || join(dataBase, 'memories'));
  if (previous && requestedData !== previous.dataDir) throw new Error('Memories is installed with a different data directory. Use the installed directory or uninstall first.');
  const data = requestedData;
  const changes: Change[] = [];

  function plan(path: string, after?: Change['after']): void {
    checkParents(path);
    const before = snapshot(path);
    if (before?.kind === after?.kind && before?.value === after?.value) return;
    changes.push({ path, before, after });
  }

  function managed(path: string, wanted: NonNullable<Change['after']>, enabled: boolean): void {
    checkParents(path);
    const before = snapshot(path);
    if (before && (before.kind !== wanted.kind || before.value !== wanted.value)) {
      throw new Error(`Conflicting file preserved: ${path}`);
    }
    plan(path, enabled ? wanted : undefined);
  }

  function asset(path: string, source: string | undefined, format: 'markdown' | 'javascript'): void {
    const existing = file(path);
    const marker = existing?.match(assetMarker);
    if (existing !== undefined && (!marker || digest(existing.slice(0, marker.index)) !== (marker[1] ?? marker[2]))) {
      throw new Error(`Conflicting file preserved: ${path}`);
    }
    if (source === undefined) { plan(path); return; }
    const hash = digest(source);
    const footer = format === 'markdown' ? `<!-- memories-managed: ${hash} -->` : `// memories-managed: ${hash}`;
    plan(path, { kind: 'file', value: `${source}\n${footer}\n` });
  }

  function skillFiles(directory: string): void {
    for (const name of skills) {
      const source = join(repo, 'skills', name, 'SKILL.md');
      const content = installing ? file(source) : undefined;
      if (installing && content === undefined) throw new Error(`Missing skill asset: ${source}`);
      asset(join(directory, 'skills', name, 'SKILL.md'), content, 'markdown');
    }
  }

  function codexConfig(): void {
    const path = join(codex, 'config.toml');
    const original = file(path);
    const content = original ?? '';
    const start = '# BEGIN MEMORIES MANAGED MCP\n';
    const end = '# END MEMORIES MANAGED MCP\n';
    const expected = { command: launcher, args: ['mcp', '--data-dir', data] };
    const entry = start + '[mcp_servers.memories]\n'
      + `command = ${JSON.stringify(expected.command)}\nargs = ${JSON.stringify(expected.args)}\n` + end;
    const server = (value: string): unknown => {
      try {
        const configured = objectSchema.safeParse(parseToml(value).mcp_servers).data?.memories;
        const table = objectSchema.safeParse(configured);
        return table.success ? { ...table.data } : configured;
      } catch {
        throw new Error(`Unable to safely edit TOML configuration: ${path}`);
      }
    };
    const configured = server(content);
    const offset = content.indexOf(start);
    if (offset < 0 && !installing) return;
    if (offset >= 0) {
      if (!isDeepStrictEqual(configured, expected) || !content.startsWith(entry, offset) || content.indexOf(start, offset + start.length) >= 0
          || server(content.slice(0, offset) + content.slice(offset + entry.length)) !== undefined) {
        throw new Error(`Conflicting managed MCP entry preserved: ${path}`);
      }
      if (!installing && owned.has(path)) { plan(path, { kind: 'file', value: content.slice(0, offset) + content.slice(offset + entry.length) }); owned.delete(path); }
    } else {
      if (configured !== undefined || content.includes(end)) throw new Error(`Conflicting MCP entry preserved: ${path}`);
      if (installing) {
        const next = content + (content && !content.endsWith('\n') ? '\n' : '') + entry;
        if (!isDeepStrictEqual(server(next), expected)) throw new Error(`Unable to safely edit TOML configuration: ${path}`);
        plan(path, { kind: 'file', value: next });
        owned.add(path);
      }
    }
  }

  function codexCapture(): void {
    const path = join(codex, 'hooks.json');
    const original = file(path);
    const content = original ?? '{}\n';
    const keys = ['hooks', 'Stop'];
    const hooks = objectAt(content, path, ['hooks']);
    if (hooks !== undefined && !objectSchema.safeParse(hooks).success) throw new Error(`Invalid hooks object: ${path}`);
    const existing = objectAt(content, path, keys);
    if (existing !== undefined && !Array.isArray(existing)) throw new Error(`Invalid Stop hooks: ${path}`);
    const handler = captureEntrypoint;
    const command = ['node', '--experimental-strip-types', handler, 'codex-stop', data].map(shellWord).join(' ');
    const item = { hooks: [{ type: 'command', command, timeout: 30 }] };
    const entries: unknown[] = existing ?? [];
    const matches = entries.flatMap((candidate, index) => isDeepStrictEqual(candidate, item) ? [index] : []);
    if (matches.length > 1 || entries.some(candidate => JSON.stringify(candidate).includes(handler) && !isDeepStrictEqual(candidate, item))) {
      throw new Error(`Conflicting capture hook preserved: ${path}`);
    }
    if (installing && !matches.length) {
      plan(path, { kind: 'file', value: applyEdits(content, modify(content, [...keys, -1], item, { ...jsonOptions, isArrayInsertion: true })) });
      owned.add(path);
    }
    if (!installing && matches.length && owned.has(path)) {
      plan(path, { kind: 'file', value: removeJsonEntry(content, path, [...keys, matches[0]!]) });
      owned.delete(path);
    }
  }

  function openCodeConfig(): void {
    if (process.env.OPENCODE_CONFIG || process.env.OPENCODE_CONFIG_CONTENT) {
      throw new Error('Unset OPENCODE_CONFIG and OPENCODE_CONFIG_CONTENT before managing the OpenCode global configuration.');
    }
    const paths = ['opencode.json', 'opencode.jsonc', 'config.json'].map(name => join(opencode, name));
    const present = paths.filter(path => { checkParents(path); return snapshot(path); });
    if (present.length > 1) throw new Error('Multiple OpenCode global configs found. Consolidate them before installing Memories.');
    const path = present[0] ?? paths[0]!;
    const original = file(path);
    const content = original ?? '{}\n';
    const entry = { type: 'local', command: [launcher, 'mcp', '--data-dir', data], enabled: true };
    const keys = ['mcp', 'memories'];
    const mcp = objectAt(content, path, ['mcp']);
    if (mcp !== undefined && !objectSchema.safeParse(mcp).success) throw new Error(`Invalid MCP object: ${path}`);
    const existing = objectAt(content, path, keys);
    if (existing !== undefined && !isDeepStrictEqual(existing, entry)) throw new Error(`Conflicting MCP entry preserved: ${path}`);
    if (existing === undefined && !installing) return;
    if (existing !== undefined) {
      if (!installing && owned.has(path)) {
        plan(path, { kind: 'file', value: removeJsonEntry(content, path, keys) });
        owned.delete(path);
      }
      return;
    }
    const value = installing
      ? applyEdits(content, modify(content, keys, entry, jsonOptions))
      : removeJsonEntry(content, path, keys);
    plan(path, { kind: 'file', value });
    if (installing) owned.add(path);
  }

  function openCodeCapture(): void {
    const path = join(opencode, 'plugins/memories-capture.ts');
    if (!installing) { asset(path, undefined, 'javascript'); return; }
    const template = file(join(repo, 'adapters/opencode-capture.ts'));
    if (!template) throw new Error('Missing OpenCode capture template.');
    const value = template.replaceAll('__MEMORIES_CAPTURE_PATH__', () => JSON.stringify(captureEntrypoint))
      .replaceAll('__MEMORIES_CAPTURE_DATA_DIR__', () => JSON.stringify(data));
    asset(path, value, 'javascript');
  }

  if (target !== 'opencode') {
    if (!adaptersOnly) { codexConfig(); skillFiles(codex); }
    if (capture || !installing) codexCapture();
  }
  if (target !== 'codex') {
    if (!adaptersOnly) { openCodeConfig(); skillFiles(opencode); }
    if (capture || !installing) openCodeCapture();
  }
  if (installing) {
    const before = snapshot(bin);
    const npmOwnedLauncher = before?.kind === 'link' && resolve(dirname(bin), before.value) === resolve(launcher);
    if (!npmOwnedLauncher) managed(bin, { kind: 'link', value: launcher }, true);
    if (!before) owned.add(bin);
  } else if (operation === 'uninstall' && owned.has(bin)) {
    managed(bin, { kind: 'link', value: launcher }, false);
    owned.delete(bin);
  }
  const stateAfter = operation === 'uninstall' ? undefined : JSON.stringify({ dataDir: data, owned: [...owned], configRoots }, null, 2) + '\n';
  plan(statePath, stateAfter ? { kind: 'file', value: stateAfter } : undefined);

  console.log(`Data directory (preserved): ${data}`);
  if (!changes.length) console.log('Already in the requested state.');
  for (const change of changes) {
    console.log(`${change.after ? change.before ? 'Update' : 'Create' : 'Remove'} ${change.path}`);
  }
  if (!apply) { console.log('Preview only. Repeat with --apply to make these changes.'); return; }

  for (const { path, before, after } of changes) {
    checkParents(path);
    if (!isDeepStrictEqual(snapshot(path), before)) throw new Error(`File changed during installation: ${path}`);
    if (!after) { unlinkSync(path); continue; }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (after.kind === 'link') { symlinkSync(after.value, path); continue; }
    const temporary = mkdtempSync(join(dirname(path), '.memories-install-'));
    try {
      const pending = join(temporary, 'config');
      writeFileSync(pending, after.value, { flag: 'wx', mode: 0o600 });
      if (before) {
        const created = lstatSync(pending);
        if (created.uid !== before.uid || created.gid !== before.gid) chownSync(pending, before.uid, before.gid);
        chmodSync(pending, before.mode);
      }
      if (!isDeepStrictEqual(snapshot(path), before)) throw new Error(`File changed during installation: ${path}`);
      renameSync(pending, path);
    } finally {
      rmSync(temporary, { recursive: true });
    }
  }
  console.log('Applied. Restart the affected agent sessions to reload their configuration.');
}

try {
  installer(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Installer failed');
  process.exitCode = 1;
}
