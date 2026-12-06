import { pathToFileURL } from 'node:url';
import { Effect } from 'effect';
import { z } from 'zod';
import { readStructuredInput } from './cli-input.ts';
import { SharedCoreClient } from './shared-core.ts';
import { defaultDataRoot } from './storage.ts';

const identity = z.object({ sessionId: z.string().trim().min(1).max(120), sessionAgent: z.enum(['codex', 'opencode']) });
const workspace = z.string().min(1).max(2_000);
const codexStop = z.object({
  hook_event_name: z.literal('Stop'), session_id: identity.shape.sessionId, cwd: workspace,
  stop_hook_active: z.boolean(),
});
const openCodeSuccess = z.object({
  type: z.literal('session.execution.succeeded'), sessionId: identity.shape.sessionId, workspace,
}).strict();
const captureResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('staged') }).strict(),
  z.object({ status: z.literal('discarded') }).strict(),
  z.object({ status: z.literal('skipped'), reason: z.string() }).strict(),
  z.object({ status: z.literal('saved'), checkpointId: z.string(), coverage: z.literal('partial') }).strict(),
]);

async function captureCall(client: SharedCoreClient, operation: 'capture-stage' | 'capture-discard' | 'capture-deliver', input: unknown) {
  return captureResult.parse(await client.call(operation, input));
}

async function withCore<T>(dataDir: string, action: (client: SharedCoreClient) => Promise<T>): Promise<T> {
  return Effect.runPromise(Effect.tryPromise({ try: async () => {
    const client = new SharedCoreClient(dataDir);
    try {
      await client.connect();
      return await action(client);
    } finally { client.close(); }
  }, catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)) }));
}

export async function runCapture(command: string, dataDir: string, input: unknown) {
  switch (command) {
    case 'stage': return await withCore(dataDir, (client) => captureCall(client, 'capture-stage', input));
    case 'discard': return await withCore(dataDir, (client) => captureCall(client, 'capture-discard', input));
    case 'codex-stop': {
      if (process.env.CODEX_THREAD_SOURCE === 'memories-extraction') return { status: 'skipped', reason: 'extraction-session' };
      const event = codexStop.safeParse(input);
      if (!event.success || event.data.stop_hook_active) return { status: 'skipped', reason: event.success ? 'continued-stop-hook' : 'unsupported-event' };
      return await withCore(dataDir, (client) => captureCall(client, 'capture-deliver', {
        sessionAgent: 'codex', sessionId: event.data.session_id, workspace: event.data.cwd,
      }));
    }
    case 'opencode-success': {
      const event = openCodeSuccess.safeParse(input);
      if (!event.success) return { status: 'skipped', reason: 'unsupported-event' };
      return await withCore(dataDir, (client) => captureCall(client, 'capture-deliver', {
        sessionAgent: 'opencode', sessionId: event.data.sessionId, workspace: event.data.workspace,
      }));
    }
    default: throw new Error('Usage: capture.ts <stage|discard|codex-stop|opencode-success> [data-dir] < input.json');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const command = process.argv[2] ?? '';
    const result = await runCapture(command, process.argv[3] ?? defaultDataRoot(), await readStructuredInput(undefined, process.stdin));
    const output = command === 'codex-stop'
      ? result.status === 'saved' && 'checkpointId' in result
        ? { systemMessage: `Memories checkpoint ${result.checkpointId} saved with partial coverage.` }
        : {}
      : result;
    process.stdout.write(JSON.stringify(output) + '\n');
  } catch {
    const delivery = process.argv[2] === 'codex-stop' || process.argv[2] === 'opencode-success';
    const reason = delivery
      ? 'Lifecycle save could not be confirmed. Check the task briefing and use manual save if needed.'
      : 'Capture command failed. Check input, active scope, and access to the private data root.';
    process.stderr.write(JSON.stringify({ status: 'failed', reason }) + '\n');
    process.exitCode = 1;
  }
}
