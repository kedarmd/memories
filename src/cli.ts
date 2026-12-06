#!/usr/bin/env node
import { stdin, stdout, stderr } from 'node:process';
import { basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { Effect } from 'effect';
import { readStructuredInput } from './cli-input.ts';
import { defaultDataRoot } from './storage.ts';
import { SharedCoreClient, runCoreMode } from './shared-core.ts';

const help = `Memories CLI — explicitly scoped operations through a shared local core

Usage:
  memories <command> [--input <file|->] [--data-dir <directory>]

Setup through bin/memories:
  install|disable|uninstall --help   Preview and apply local harness setup
  capture-stage [--data-dir DIR]   Stage an explicitly approved lifecycle draft on stdin
  capture-discard [--data-dir DIR] Discard a staged draft by session identity on stdin

Commands:
  register-project   Register or reuse a project
  projects [--archived] List active or archived projects
  project-update      Update a project name, verified repository root or primary branch (JSON input)
  project-archive    Reversibly archive a project (JSON input)
  project-restore-preview Inspect the current repository identity before a legacy restore (JSON input)
  project-restore    Restore an archived project (JSON input)
  task-create        Create or reuse a task by project and objective
  session-associate  Explicitly associate or switch a session to one task
  checkpoint-save    Save an attributed checkpoint (after lifecycle changes include a fresh task-briefing lifecycleVersion)
  checkpoint-update  Save through the matching active association (after lifecycle changes include task-briefing lifecycleVersion)
  task-load          Load a bounded packet for an explicit project and task
  task-briefing      Load a compact source-attributed task briefing
  executor-configure Explicitly authorize the global Codex provider/model and data categories
  executor-disable   Disable future extraction inference
  ui                 Start the private local browser explorer
  extraction-enqueue Queue extraction for one saved checkpoint
  extraction-inspect Inspect one scoped extraction job and proposal
  extraction-retry   Explicitly retry one failed/review-required extraction job
  extraction-delete Delete the proposal artifact while preserving its checkpoint

  refresh-configure  Explicitly select a registered project's local primary branch
  refresh-provider-configure Grant project-source consent for the global Codex model
  refresh-provider-disable Revoke scoped provider refresh consent
  refresh-enqueue    Pin a read-only Git refresh; provider mode accepts explicit bounded paths
  refresh-inspect    Read scoped status, evidence and review
  refresh-retry      Explicitly retry a failed refresh
  knowledge-inspect  List current sections, recent jobs and review items
  knowledge-search   Search current sections and optional task history
  knowledge-review   Resolve a scoped review item with a rationale

Structured JSON is read from --input FILE or stdin and is limited to 128,000 bytes. Each command accepts one JSON object.
Set MEMORIES_DATA_DIR (or XDG_DATA_HOME) to choose an isolated data root.
Linux default: ~/.local/share/memories; the data directory is created with mode 0700.

Examples:
  memories register-project                 Interactively register the current Git repository
  memories register-project --input project.json
  cat checkpoint.json | memories checkpoint-save
  memories task-load --input scope.json --data-dir /tmp/memories-test
`;

type ParsedArgs = { command: string; inputFile?: string; dataDir?: string; port?: number; archived?: boolean; confirm?: boolean };
function parseArgs(args: string[]): ParsedArgs {
  const command = args[0] ?? 'help';
  let inputFile: string | undefined;
  let dataDir: string | undefined;
  let port: number | undefined;
  let archived = false;
  let confirm = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { command: 'help' };
    if (arg === '--archived') { archived = true; continue; }
    if (arg === '--confirm') { confirm = true; continue; }
    if (arg === '--input') {
      const value = args[++i];
      if (!value) throw new Error('--input requires a file path or -');
      inputFile = value;
    } else if (arg === '--data-dir') {
      const value = args[++i];
      if (!value) throw new Error('--data-dir requires a directory path');
      dataDir = value;
    } else if (arg === '--port') {
      const value = Number(args[++i]);
      if (!Number.isInteger(value) || value < 1 || value > 65_535) throw new Error('--port must be an integer from 1 to 65535');
      port = value;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command, ...(inputFile === undefined ? {} : { inputFile }), ...(dataDir === undefined ? {} : { dataDir }), ...(port === undefined ? {} : { port }), ...(archived ? { archived } : {}), ...(confirm ? { confirm } : {}) };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

async function interactiveRegistration(client: SharedCoreClient): Promise<unknown> {
  let root: string;
  try { root = git(process.cwd(), 'rev-parse', '--show-toplevel'); }
  catch { throw new Error('The current directory is not inside a Git repository. Run this command from a repository, or use --input project.json.'); }
  const idBase = (basename(root).toLowerCase().replace(/[^a-z0-9._:-]+/gu, '-').replace(/^[^a-z0-9]+/u, '') || 'project').slice(0, 100);
  const used = new Set<string>();
  let offset = 0;
  while (true) {
    const page = await client.call('project-list', { offset, limit: 100 }) as { items?: Array<{ id: string }>; hasMore?: boolean };
    for (const item of page.items ?? []) used.add(item.id);
    offset += page.items?.length ?? 0;
    if (!page.hasMore || !page.items?.length) break;
  }
  offset = 0;
  while (true) {
    const page = await client.call('project-list', { offset, limit: 100, archived: true }) as { items?: Array<{ id: string }>; hasMore?: boolean };
    for (const item of page.items ?? []) used.add(item.id);
    offset += page.items?.length ?? 0;
    if (!page.hasMore || !page.items?.length) break;
  }
  let id = idBase;
  for (let suffix = 2; used.has(id); suffix += 1) id = `${idBase}-${suffix}`;
  const name = (basename(root) || root).slice(0, 160);
  const rl = createInterface({ input: stdin, output: stdout, terminal: true });
  const controller = new AbortController();
  const abort = () => { controller.abort(); rl.close(); };
  rl.once('SIGINT', abort);
  process.once('SIGINT', abort);
  try {
    const proposedId = (await rl.question(`Project ID [${id}]: `, { signal: controller.signal })).trim() || id;
    const proposedName = (await rl.question(`Display name [${name}]: `, { signal: controller.signal })).trim() || name;
    stdout.write(`\nCanonical Git repository root: ${root}\n`);
    const answer = (await rl.question(`Register project "${proposedName}" as ${proposedId}? [y/N] `, { signal: controller.signal })).trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') return { cancelled: true };
    return client.call('register-project', { id: proposedId, name: proposedName, gitRoot: root });
  } finally { process.removeListener('SIGINT', abort); rl.removeListener('SIGINT', abort); rl.close(); }
}

async function run(): Promise<void> {
  try {
    if (await runCoreMode(process.argv.slice(2))) return;
    const args = parseArgs(process.argv.slice(2));
    if (args.command === 'help' || args.command === '--help') {
      stdout.write(help);
      return;
    }
    if (args.command === 'ui') {
      const { createBrowserServer, listenBrowser } = await import('./web-server.ts');
      const client = new SharedCoreClient(args.dataDir ?? defaultDataRoot());
      await client.connect();
      let browser: ReturnType<typeof createBrowserServer>;
      let url: string;
      try {
        browser = createBrowserServer(client);
        url = await listenBrowser(browser, args.port);
      } catch (error) { client.close(); throw error; }
      stdout.write(`Memories browser is available at ${url}\nKeep this terminal open. Press Ctrl+C to stop.\n`);
      let stopping = false;
      const stop = () => { if (stopping) return; stopping = true; void browser.close().finally(() => client.close()); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      return;
    }
    if (!['register-project', 'projects', 'project-update', 'project-archive', 'project-restore-preview', 'project-restore', 'task-create', 'session-associate', 'checkpoint-save', 'checkpoint-update', 'task-load', 'task-briefing', 'executor-configure', 'executor-disable', 'extraction-enqueue', 'extraction-inspect', 'extraction-retry', 'extraction-delete', 'refresh-configure', 'refresh-provider-configure', 'refresh-provider-disable', 'refresh-enqueue', 'refresh-inspect', 'refresh-retry', 'knowledge-inspect', 'knowledge-search', 'knowledge-review'].includes(args.command)) {
      throw new Error(`Unknown command: ${args.command}. Run memories --help for usage.`);
    }
    if (stdin.isTTY && (args.inputFile === undefined || args.inputFile === '-') && !['register-project', 'projects', 'executor-disable'].includes(args.command)) {
      throw new Error(`This command requires JSON input. Use --input FILE or pipe JSON to it; interactive registration is available with memories register-project.`);
    }
    if (args.command === 'register-project' && args.inputFile === undefined && stdin.isTTY) {
      const client = new SharedCoreClient(args.dataDir ?? defaultDataRoot());
      await client.connect();
      try {
        const result = await interactiveRegistration(client);
        stdout.write(`${JSON.stringify({ ok: true, command: args.command, coreIdentity: client.identity, result }, null, 2)}\n`);
      } finally { client.close(); }
      return;
    }
    const input = ['executor-disable', 'projects'].includes(args.command) ? {} : await readStructuredInput(args.inputFile, stdin);
    if (args.command === 'project-archive' && !args.confirm) {
      if (!stdin.isTTY) throw new Error('Archiving needs explicit confirmation. Use --confirm after reviewing the project ID in the input.');
      const rl = createInterface({ input: stdin, output: stdout, terminal: true });
      try {
        const value = (await rl.question('Archive this project and invalidate its active session associations? [y/N] ')).trim().toLowerCase();
        if (value !== 'y' && value !== 'yes') { stdout.write('{"ok":true,"command":"project-archive","result":{"cancelled":true}}\n'); return; }
      } finally { rl.close(); }
    }
    const client = new SharedCoreClient(args.dataDir ?? defaultDataRoot());
    await client.connect();
    let result: unknown;
    const coreIdentity = client.identity;
    const coreOperation = args.command === 'projects' ? 'project-list' : args.command;
    try {
      result = await Effect.runPromise(Effect.tryPromise({
        try: () => client.call(coreOperation as 'register-project' | 'project-list' | 'project-update' | 'project-archive' | 'project-restore-preview' | 'project-restore' | 'task-create' | 'session-associate' | 'checkpoint-save' | 'checkpoint-update' | 'task-load' | 'task-briefing' | 'executor-configure' | 'executor-disable' | 'extraction-enqueue' | 'extraction-inspect' | 'extraction-retry' | 'extraction-delete' | 'refresh-configure' | 'refresh-provider-configure' | 'refresh-provider-disable' | 'refresh-enqueue' | 'refresh-inspect' | 'refresh-retry' | 'knowledge-inspect' | 'knowledge-search' | 'knowledge-review', args.command === 'projects' ? { offset: 0, limit: 100, archived: args.archived ?? false } : input),
        catch: (error) => error instanceof Error ? error : new Error(String(error)),
      }));
    } finally { client.close(); }
    stdout.write(`${JSON.stringify({ ok: true, command: args.command, coreIdentity, result }, null, 2)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const remoteCode = error instanceof Error && 'code' in error ? String(error.code) : undefined;
    const code = remoteCode ?? (message.includes('Unknown project') || message.includes('Unknown task') ? 'scope_error' :
      message.includes('already exists') || message.includes('already in use') ? 'conflict' :
      message.startsWith('[') || message.includes('validation') || message.includes('Invalid input') ||
        message.startsWith('Structured input') || message.startsWith('Input must') ? 'invalid_input' : 'error');
    stderr.write(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
    process.exitCode = 1;
  }
}

await run();
