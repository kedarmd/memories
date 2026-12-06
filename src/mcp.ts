#!/usr/bin/env node
import { stdin, stderr } from 'node:process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SharedCoreClient, runCoreMode } from './shared-core.ts';
import { associateSessionInput, createTaskInput, defaultDataRoot, enqueueExtractionInput, inspectExtractionInput, loadTaskBriefingInput, loadTaskInput, registerProjectInput, retryExtractionInput, saveCheckpointInput, updateCheckpointInput } from './storage.ts';
import { MAX_MCP_FRAME_BYTES } from './runtime-limits.ts';

import { configurePrimary, configureRefreshProvider, requestRefresh, projectScope, refreshScope, inspectRefresh, knowledgeInspect, knowledgeSearch, resolveKnowledgeReview } from './knowledge-contracts.ts';

const dataDirIndex = process.argv.indexOf('--data-dir');
const dataRoot = dataDirIndex >= 0 ? process.argv[dataDirIndex + 1] ?? defaultDataRoot() : defaultDataRoot();

const core = new SharedCoreClient(dataRoot);
const server = new McpServer({ name: 'memories', version: '0.2.0' }, { maxToolInputElements: 2_000 });

function addTool(name: string, description: string, schema: z.ZodObject, operation: 'register-project' | 'task-create' | 'session-associate' | 'checkpoint-save' | 'checkpoint-update' | 'task-load' | 'task-briefing' | 'extraction-enqueue' | 'extraction-inspect' | 'extraction-retry' | 'extraction-delete' | 'refresh-configure' | 'refresh-provider-configure' | 'refresh-provider-disable' | 'refresh-enqueue' | 'refresh-inspect' | 'refresh-retry' | 'knowledge-inspect' | 'knowledge-search' | 'knowledge-review'): void {
  server.registerTool(name, { description, inputSchema: schema }, async (input, extra) => {
    try {
      const result = await core.call(operation, schema.parse(input), extra.signal);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, operation, result }) }], structuredContent: { ok: true, operation, result: result as object } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'application_error';
      const body = { ok: false, error: { code, message } };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body };
    }
  });
}

addTool('register_project', 'Register or reuse a project in the shared Memories database.', registerProjectInput, 'register-project');
addTool('task_create', 'Create or reuse a task under an explicit project scope.', createTaskInput, 'task-create');
addTool('session_associate', 'Explicitly associate this named coding session with one task; calling again explicitly switches its active task.', associateSessionInput, 'session-associate');
addTool('checkpoint_save', 'Persist an attributed checkpoint; saved means durably committed only. After a project root or archive lifecycle change, include lifecycleVersion from a fresh task_briefing.', saveCheckpointInput, 'checkpoint-save');
addTool('checkpoint_update', 'Persist an attributed checkpoint only when this session is actively associated with the same project, task, harness, and workspace. After an archive or root lifecycle change, include lifecycleVersion from a fresh task_briefing; retain that exact version for retries and prepare a new checkpoint after a stale-version rejection.', updateCheckpointInput, 'checkpoint-update');
addTool('task_load', 'Load up to 20 checkpoints for an explicit project and task.', loadTaskInput, 'task-load');
addTool('task_briefing', 'Load a deterministic source-attributed briefing for one explicitly associated session, project, and task, bounded to 32,000 checkpoint bytes.', loadTaskBriefingInput, 'task-briefing');
addTool('extraction_enqueue', 'Queue extraction for one explicitly selected saved checkpoint. This transmits only consented, redacted checkpoint data to the configured global provider; result remains proposed-unverified.', enqueueExtractionInput, 'extraction-enqueue');
addTool('extraction_inspect', 'Inspect a job, attempts, and any proposed-unverified proposal within its exact project/task scope.', inspectExtractionInput, 'extraction-inspect');
addTool('extraction_retry', 'Explicitly retry one failed or review-required extraction job after checking current consent.', retryExtractionInput, 'extraction-retry');
addTool('extraction_delete', 'Delete stored extraction proposal content while retaining the saved checkpoint and job audit status.', inspectExtractionInput, 'extraction-delete');
addTool('refresh_configure', 'Explicitly select a local primary branch.', configurePrimary, 'refresh-configure');
addTool('refresh_provider_configure', 'Grant repository-source consent for the specified project and model.', configureRefreshProvider, 'refresh-provider-configure');
addTool('refresh_provider_disable', 'Revoke repository-source consent for the specified project.', projectScope, 'refresh-provider-disable');
addTool('refresh_enqueue', 'Pin and queue an explicit Git refresh. Provider mode requires separately configured repository-source consent.', requestRefresh, 'refresh-enqueue');
addTool('refresh_inspect', 'Inspect scoped refresh status and evidence.', inspectRefresh, 'refresh-inspect');
addTool('refresh_retry', 'Explicitly retry a failed refresh.', refreshScope, 'refresh-retry');
addTool('knowledge_inspect', 'Inspect scoped current sections and reviews.', knowledgeInspect, 'knowledge-inspect');
addTool('knowledge_search', 'Search current project knowledge and optional task continuity.', knowledgeSearch, 'knowledge-search');
addTool('knowledge_review', 'Resolve a scoped refresh review with an explicit rationale.', resolveKnowledgeReview, 'knowledge-review');
server.resource('runtime-identity', 'memories://runtime/identity', async (uri) => ({
  contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(core.identity) }],
}));

async function run(): Promise<void> {
  if (await runCoreMode(process.argv.slice(2))) return;
  await core.connect();
  const transport = new StdioServerTransport(undefined, undefined, { maxBufferSize: MAX_MCP_FRAME_BYTES });
  transport.onerror = (error) => stderr.write(`Memories MCP transport: ${error.message}\n`);
  await server.connect(transport);
  stdin.on('close', () => { core.close(); });
  process.once('SIGTERM', () => { core.close(); void server.close(); });
  process.once('SIGINT', () => { core.close(); void server.close(); });
}

try { await run(); }
catch (error) { stderr.write(`Memories MCP adapter: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
