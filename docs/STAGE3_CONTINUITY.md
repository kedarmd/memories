# Stage 3 explicit cross-agent continuity

Stage 3 adds one explicit session operation to the accepted Stage 1/2 workflow. Project, task, session association, checkpoint writes, and loads route through the existing Linux shared core and its Drizzle/SQLite database.

## Contract

1. Register or reuse the project with `register_project` / `memories register-project`.
2. Create or reuse a task under that project with `task_create` / `memories task-create`. Supply the intended objective directly. Branch and directory names do not identify a task.
3. Associate the current session explicitly with `session_associate` / `memories session-associate`. Supply the harness name and either its available native session ID or a clearly labeled local alias. Session IDs are unique within the installation. Repeating the operation with another task or project is an explicit switch; the response includes the previous task and, when applicable, project ID.
4. Save a checkpoint explicitly with `checkpoint_save` / `memories checkpoint-save`. Include the association's session ID, caller-reported coverage, objective/progress, decisions/constraints, next step, blockers, and source references. `status: saved` is returned only after the SQLite commit. The first payload for a `(project, task, dedupeKey)` wins on retries.
5. In a fresh session, first associate that session with `session_associate` / `memories session-associate`, then call `task_briefing` / `memories task-briefing` with project ID, task ID, and that session ID. A missing or mismatched association fails visibly. The packet includes task and session identity, attributed checkpoints and source statuses. Selection is stable, newest-first, up to 20 rows and at most 32,000 checkpoint JSON bytes. `omittedCheckpointCount` and `truncated` report omitted history. Project knowledge is called out as unavailable unless explicitly stored. Source references remain `unverified`; they are not proof. The original `task_load` remains available with its Stage 2 response contract.

Association is a current pointer. It does not rewrite checkpoint history. There is no automatic capture, task inference, extraction, source verification, or project refresh.

## CLI example

Set `MEMORIES_DATA_DIR` to a private data root shared by the clients. CLI requests use the shared core, so do not open a second database or write directly to SQLite.

```sh
export MEMORIES_DATA_DIR="$HOME/.local/share/memories"
memories register-project --input project.json
memories task-create --input task.json
memories session-associate --input association.json
memories checkpoint-save --input checkpoint.json
memories task-briefing --input scope.json
```

The exact input shapes and bounds are the Zod contracts in `src/storage.ts`. `association.json` contains `projectId`, `taskId`, `sessionId`, `sessionAgent`, and `workspace`. `scope.json` contains `projectId`, `taskId`, and the associated `sessionId`. Use a unique `dedupeKey` for each deliberate checkpoint update. If the save response is interrupted, retry the same key and inspect the returned original record.

## Real Codex to OpenCode walkthrough (Linux)

This procedure uses a throwaway fixture repository and a fresh data root. Use synthetic code only. Both harnesses use the developer's already configured provider. The task specific checkpoint includes a decision and next step that are deliberately absent from the continuation prompt. Keep raw agent event logs outside the fixture and remove them after recording sanitized results.

1. Create a mode `0700` temporary directory for the fixture, Memories data, and evidence. Create a tiny parser project with one baseline test, initialize Git, and record the initial commit. Register that exact fixture root and create one task through the CLI. Record the returned IDs.
2. Start a real Codex `exec --ephemeral --json` session in the fixture. Provide only the task objective and work request. Its session must call `session_associate`, implement a partial feature, run the tests it claims, then call `checkpoint_save` with its session ID or a clearly marked alias. The checkpoint should contain the observed progress, a decision, the remaining next step, partial coverage, and file/commit references. Wait for the tool result with `status: saved` before that session exits. Do not submit a prepared checkpoint fixture.
3. Inspect the MCP call result and save receipt ID. Exit Codex completely. Wait for the 1-second idle grace, confirm the reported core PID has exited, then start a fresh CLI `task-briefing` request with the same explicit session association and record the new core identity and checkpoint ID. Confirm the loaded checkpoint is from the same project/task and all references are `unverified`.
4. Independently check each cited path/commit against the fixture and note whether it supports the particular claim. This does not promote the stored checkpoint.
5. In the disposable fixture, run `opencode mcp add memories -- node --experimental-strip-types /absolute/path/to/memories/src/mcp.ts --data-dir /absolute/path/to/data`. This writes only the fixture project config. Confirm it with `opencode debug config` and `opencode mcp list`. Start a fresh `opencode run --standalone --auto --format json` process with a neutral instruction: continue the named Memories task, associate the supplied local session alias, call `task_briefing` with that alias, use the returned packet, implement the next step, and run the tests. Do not include checkpoint text or the distinguishing decision in the prompt. Capture tool calls and the resulting diff locally.
6. Confirm OpenCode loaded through `task_briefing` over MCP, attributed its chosen next step to the loaded checkpoint, completed the predetermined step, and passed the fixture tests. Record source checks and diff. Remove temporary harness config, raw logs, and the temporary fixture/data directories after preserving sanitized evidence.

Codex can receive per-invocation MCP configuration through its `-c mcp_servers.<name>...` CLI overrides. A scoped invocation has this form:

```sh
codex exec --ignore-user-config --ephemeral --approve-for-me --json -C "$fixture" \
  -c 'mcp_servers.memories.command="node"' \
  -c 'mcp_servers.memories.args=["--experimental-strip-types","/absolute/path/to/memories/src/mcp.ts","--data-dir","/absolute/path/to/data"]' \
  'Perform the agreed partial task, explicitly associate this session, save an attributed checkpoint, and wait for its receipt.'
```

The OpenCode project config is temporary and must be removed before final fixture diff review. Exact CLI flags vary by installed release; record `codex --version` and `opencode --version`. Both harnesses start the production stdio adapter and share the same data root. A direct CLI briefing used to inspect durability must not be presented as the continuation agent's retrieval call.

## Recorded Issue #19 experiment

On Linux x86_64 with Node.js `v24.21.0`, Codex CLI `0.172.0`, and OpenCode `v2.3.0`, the synthetic label-parser fixture began at commit `a989b89d4e8374586946eb2690eb7d9565bbf9d2`. Codex used the actual MCP adapter, explicitly associated local alias `codex-real-origin-issue19` with task `issue19-label-handoff`, implemented quoted commas and focused tests, then saved checkpoint `cp_fe2aace46a00f86215cbc28c`. Codex's JSON event stream reported native thread ID `01a23340-84d4-7861-ab81-aff695ae9224`; that ID was only available to the outer CLI event recorder, not the active tool call, so the checkpoint uses the clearly documented local alias. The completed `checkpoint_save` was at event 16 before `turn.completed` at event 18. The receipt was `saved`, partial, attributed to Codex and the fixture worktree, and its `src/labels.mjs` reference remained `unverified`. The fixture's five tests passed, and `git diff --check` passed.

The task objective was intentionally generic. The checkpoint recorded that leading `@` is ordinary label text and must be preserved, with doubled-quote decoding as the next step. An independent source check found the cited file in the fixture and the passing tests cover quoted commas, whitespace, empty fields, and `@` preservation. No Codex transcript or event log is committed.

The shared core identity observed before Codex was `b31f0177-1c3e-4db5-bd2d-3895ac9da378` (PID `386357`). After Codex exited, the identity observer disconnected; the old PID exited. A fresh CLI briefing started core `8de7e4b9-ee3e-44ad-95ec-e32ab5969962` (PID `389023`) and loaded the saved checkpoint from the same project/task.

OpenCode was launched as a fresh real CLI process with the fixture project config and neutral continuation prompt. It exited before making an MCP call because the configured provider returned HTTP 401 `api_key_expired`. `opencode mcp list` also reported no configured servers on this installed version despite `opencode debug config` listing the fixture config. This does not demonstrate OpenCode loading or completing the task. No credential was read, copied, or changed. A working provider and verified OpenCode MCP discovery are needed for owner acceptance. No SDK client was substituted for that missing evidence.

An optional no-packet control can use a copy of the post-Codex fixture and the same neutral prompt without MCP context. Report the result as a bounded comparison only; a single pair does not establish general transfer quality.

## Boundaries

The accepted shared core currently supports Linux only. Data-root isolation is per configured root and OS user, not per same-user process. The workflow persists explicit agent-authored checkpoints. It does not ingest native transcripts, guarantee source correctness, or claim general cross-agent performance from one handoff.
