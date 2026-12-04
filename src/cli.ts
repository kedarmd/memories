#!/usr/bin/env node
import { stdin, stdout, stderr } from 'node:process';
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
  task-create        Create or reuse a task by project and objective
  session-associate  Explicitly associate or switch a session to one task
  checkpoint-save    Save an attributed checkpoint (returns status: saved after commit)
  checkpoint-update  Save only through the matching active session association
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
  memories register-project --input project.json
  cat checkpoint.json | memories checkpoint-save
  memories task-load --input scope.json --data-dir /tmp/memories-test
`;

type ParsedArgs = { command: string; inputFile?: string; dataDir?: string; port?: number };
function parseArgs(args: string[]): ParsedArgs {
  const command = args[0] ?? 'help';
  let inputFile: string | undefined;
  let dataDir: string | undefined;
  let port: number | undefined;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { command: 'help' };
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
  return { command, ...(inputFile === undefined ? {} : { inputFile }), ...(dataDir === undefined ? {} : { dataDir }), ...(port === undefined ? {} : { port }) };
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
    if (!['register-project', 'task-create', 'session-associate', 'checkpoint-save', 'checkpoint-update', 'task-load', 'task-briefing', 'executor-configure', 'executor-disable', 'extraction-enqueue', 'extraction-inspect', 'extraction-retry', 'extraction-delete', 'refresh-configure', 'refresh-provider-configure', 'refresh-provider-disable', 'refresh-enqueue', 'refresh-inspect', 'refresh-retry', 'knowledge-inspect', 'knowledge-search', 'knowledge-review'].includes(args.command)) {
      throw new Error(`Unknown command: ${args.command}. Run memories --help for usage.`);
    }
    const input = args.command === 'executor-disable' ? {} : await readStructuredInput(args.inputFile, stdin);
    const client = new SharedCoreClient(args.dataDir ?? defaultDataRoot());
    await client.connect();
    let result: unknown;
    const coreIdentity = client.identity;
    try {
      result = await Effect.runPromise(Effect.tryPromise({
        try: () => client.call(args.command as 'register-project' | 'task-create' | 'session-associate' | 'checkpoint-save' | 'checkpoint-update' | 'task-load' | 'task-briefing' | 'executor-configure' | 'executor-disable' | 'extraction-enqueue' | 'extraction-inspect' | 'extraction-retry' | 'extraction-delete' | 'refresh-configure' | 'refresh-provider-configure' | 'refresh-provider-disable' | 'refresh-enqueue' | 'refresh-inspect' | 'refresh-retry' | 'knowledge-inspect' | 'knowledge-search' | 'knowledge-review', input),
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
