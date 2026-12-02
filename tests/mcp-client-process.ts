import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [root, projectId, taskId, role] = process.argv.slice(2);
if (!root || !projectId || !taskId || !role) throw new Error('Expected data root, project, task, and role');
const serverPath = new URL('../src/mcp.ts', import.meta.url).pathname;
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['--experimental-strip-types', serverPath, '--data-dir', root],
  stderr: 'pipe',
});
transport.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
const client = new Client({ name: `integration-${role}`, version: '1.0.0' });

function resultValue(value: unknown): unknown {
  const result = value as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ type: string; text?: string }> };
  if (result.isError) throw new Error(result.content?.map((part) => part.type === 'text' ? part.text ?? '' : '').join('\n'));
  return result.structuredContent?.result;
}

await client.connect(transport);
const listed = await client.listTools();
const names = listed.tools.map((tool) => tool.name).sort();
const project = resultValue(await client.callTool({ name: 'register_project', arguments: { id: projectId, name: `Synthetic ${role}` } }));
const task = resultValue(await client.callTool({ name: 'task_create', arguments: { id: taskId, projectId, objective: `Synthetic objective ${role}` } }));
const association = resultValue(await client.callTool({ name: 'session_associate', arguments: {
  projectId, taskId, sessionId: `session-${role}`, sessionAgent: role === 'one' ? 'codex' : 'opencode', workspace: `/synthetic/${role}`,
} }));
const checkpointArgs = {
  projectId, taskId, dedupeKey: 'same-key-across-scopes', summary: `summary-${role}`, details: `details-${role}`,
  sessionAgent: 'integration-test', sessionId: `session-${role}`, workspace: '/synthetic/workspace',
  coverage: { status: 'partial', notes: 'synthetic test fixture' },
  sources: [{ reference: 'synthetic.ts', kind: 'file', note: 'not independently verified' }],
};
const saved = resultValue(await client.callTool({ name: 'checkpoint_save', arguments: checkpointArgs }));
const updated = resultValue(await client.callTool({ name: 'checkpoint_update', arguments: {
  ...checkpointArgs, dedupeKey: 'association-aware-update', summary: `updated-${role}`,
  sessionAgent: role === 'one' ? 'codex' : 'opencode', workspace: `/synthetic/${role}`,
} }));
const wrongAssociationUpdate = await client.callTool({ name: 'checkpoint_update', arguments: {
  ...checkpointArgs, taskId: role === 'one' ? 'task-two' : 'task-one', dedupeKey: 'wrong-active-task',
  sessionAgent: role === 'one' ? 'codex' : 'opencode', workspace: `/synthetic/${role}`,
} });
const retryArgs = { ...checkpointArgs, summary: `changed-${role}`, details: 'retry payload must not replace original' };
const retried = resultValue(await client.callTool({ name: 'checkpoint_save', arguments: retryArgs }));
const packet = resultValue(await client.callTool({ name: 'task_load', arguments: { projectId, taskId } }));
const briefing = resultValue(await client.callTool({ name: 'task_briefing', arguments: { projectId, taskId, sessionId: `session-${role}` } }));
const wrongScope = resultValue(await client.callTool({ name: 'task_load', arguments: { projectId, taskId: role === 'one' ? 'task-two' : 'task-one' } }));
const unassociatedBriefing = await client.callTool({ name: 'task_briefing', arguments: { projectId, taskId: role === 'one' ? 'task-two' : 'task-one', sessionId: `session-${role}` } });
resultValue(await client.callTool({ name: 'register_project', arguments: { id: 'project-shared-race', name: 'Synthetic shared retry project' } }));
resultValue(await client.callTool({ name: 'task_create', arguments: { id: 'task-shared-race', projectId: 'project-shared-race', objective: 'Concurrent MCP checkpoint retry fixture' } }));
const sharedSaved = resultValue(await client.callTool({ name: 'checkpoint_save', arguments: {
  projectId: 'project-shared-race', taskId: 'task-shared-race', dedupeKey: 'two-client-same-key',
  summary: `shared-${role}`, details: `shared-detail-${role}`, sessionAgent: 'integration-test',
  workspace: '/synthetic/shared', coverage: { status: 'partial', notes: 'concurrent MCP retries' }, sources: [],
} }));
const sharedPacket = resultValue(await client.callTool({ name: 'task_load', arguments: { projectId: 'project-shared-race', taskId: 'task-shared-race' } }));
const identityRead = await client.readResource({ uri: 'memories://runtime/identity' });
const firstResource = identityRead.contents[0];
const identity = JSON.parse(firstResource && 'text' in firstResource ? firstResource.text : '{}') as { protocolVersion?: number; coreId?: string; pid?: number; dataRoot?: string };

let invalidRejected = false;
try { invalidRejected = Boolean((await client.callTool({ name: 'task_create', arguments: { projectId, id: taskId } })).isError); } catch { invalidRejected = true; }
let oversizedRejected = false;
try { oversizedRejected = Boolean((await client.callTool({ name: 'register_project', arguments: { id: `oversized-${role}`, name: 'x'.repeat(4_001) } })).isError); } catch { oversizedRejected = true; }
let unknownRejected = false;
try { unknownRejected = Boolean((await client.callTool({ name: 'not_a_memories_operation', arguments: {} })).isError); } catch { unknownRejected = true; }

await new Promise((resolve) => setTimeout(resolve, 600));
await client.close();
process.stdout.write(`${JSON.stringify({ serverInfo: client.getServerVersion(), serverCapabilities: client.getServerCapabilities(), names, project, task, association, saved, updated, wrongAssociationUpdateRejected: Boolean(wrongAssociationUpdate.isError), retried, packet, briefing, wrongScope, unassociatedBriefingRejected: Boolean(unassociatedBriefing.isError), sharedSaved, sharedPacket, identity, invalidRejected, oversizedRejected, unknownRejected })}\n`);
