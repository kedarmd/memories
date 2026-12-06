# Stage 3 explicit cross-agent continuity

Stage 3 adds one explicit session operation to the accepted Stage 1/2 workflow. Project, task, session association, checkpoint writes, and loads route through the existing Linux shared core and its Drizzle/SQLite database.

## Contract

1. Register or reuse the project with `register_project` / `memories register-project`.
2. Create or reuse a task under that project with `task_create` / `memories task-create`. Supply the intended objective directly. Branch and directory names do not identify a task.
3. Associate the current session explicitly with `session_associate` / `memories session-associate`. Supply the harness name and either its available native session ID or a clearly labeled local alias. Session IDs are unique within the installation. Repeating the operation with another task or project is an explicit switch; the response includes the previous task and, when applicable, project ID.
4. Before a session-attributed save, call `task_briefing` with the same project, task, and session. Include its `lifecycleVersion` in `checkpoint_update` / `checkpoint-update`. The write verifies the current project, task, harness, workspace, and lifecycle version in the same immediate SQLite transaction. After an archive, restore, or repository-root change, a stale or missing version fails and requires a new briefing before preparing a new checkpoint. Preserve the exact version, key, and payload for an interrupted retry; do not silently update an old draft's authorization. A retry for an already saved `(project, task, dedupeKey)` returns the original record if the session ID, harness, workspace, and lifecycle version match its historical attribution, even after that session switches tasks. `status: saved` is returned only after commit. Stage 1 `checkpoint_save` / `checkpoint-save` remains available as the lower-level compatibility contract and does not assert an active Stage 3 association, but it has the same lifecycle-version requirement after a project transition.
5. In a fresh session, first associate that session with `session_associate` / `memories session-associate`, then call `task_briefing` / `memories task-briefing` with project ID, task ID, and that session ID. A missing or mismatched association fails visibly. The packet includes task and session identity, attributed checkpoints and source statuses. Selection is stable and newest-first, up to 20 rows and at most 32,000 UTF-8 bytes for the serialized checkpoint array, including brackets and separators. The newest checkpoint is retained through a deterministic projection when needed; `metadataTruncated`, `detailsTruncated`, `sourcesOmitted`, and `omittedSourceCount` disclose omissions without cutting source references. `omittedCheckpointCount` and `truncated` report omitted history or checkpoint content. Project knowledge is called out as unavailable unless explicitly stored. Source references remain `unverified`; they are not proof. The original `task_load` remains available with its Stage 2 response contract.

Association is a current pointer. A session ID cannot be reassigned to a different harness identity; the same harness can explicitly switch project/task/workspace. Association changes do not rewrite checkpoint history. There is no automatic capture, task inference, extraction, source verification, or project refresh.

The later explicit extraction queue is documented separately in [Stage 4](STAGE4_EXTRACTION.md). It operates only after a saved checkpoint is selected and does not alter `checkpoint_update` or task briefing behavior.

## CLI example

From the repository root, set `MEMORIES_DATA_DIR` to a private data root shared by the clients. These commands invoke the checked-out source directly; they do not depend on a globally installed `memories` binary. CLI requests use the shared core, so do not open a second database or write directly to SQLite.

```sh
export MEMORIES_DATA_DIR="$(mktemp -d /tmp/memories-stage3-data.XXXXXX)"
chmod 700 "$MEMORIES_DATA_DIR"
node --experimental-strip-types src/cli.ts register-project --data-dir "$MEMORIES_DATA_DIR" < project.json
node --experimental-strip-types src/cli.ts task-create --data-dir "$MEMORIES_DATA_DIR" < task.json
node --experimental-strip-types src/cli.ts session-associate --data-dir "$MEMORIES_DATA_DIR" < association.json
node --experimental-strip-types src/cli.ts checkpoint-update --data-dir "$MEMORIES_DATA_DIR" < checkpoint-update.json
node --experimental-strip-types src/cli.ts task-briefing --data-dir "$MEMORIES_DATA_DIR" < scope.json
```

The exact input shapes and bounds are the Zod contracts in `src/storage.ts`. `association.json` contains `projectId`, `taskId`, `sessionId`, `sessionAgent`, and `workspace`. `checkpoint-update.json` contains all Stage 1 checkpoint fields, the associated `sessionId`, and the `lifecycleVersion` from a task briefing for that association; `scope.json` contains `projectId`, `taskId`, and the associated `sessionId`. Use a unique `dedupeKey` for each deliberate checkpoint update. If the response is interrupted, retry the same key and exact payload. If the lifecycle version is rejected, resolve the association and prepare a new checkpoint from a fresh briefing. To exercise the Stage 1 compatibility contract, replace `checkpoint-update` with `checkpoint-save` and omit `sessionId`; include a fresh `lifecycleVersion` after a project transition.

## Real Codex to OpenCode walkthrough (Linux)

This procedure uses a throwaway fixture repository and a fresh data root. Use synthetic code only. Both harnesses use the developer's already configured provider. The task specific checkpoint includes a decision and next step that are deliberately absent from the continuation prompt. Keep raw agent event logs outside the fixture and remove them after recording sanitized results.

1. Create a mode `0700` temporary directory for the fixture, Memories data, and evidence. Create a tiny parser project with one baseline test, initialize Git, and record the initial commit. Register that exact fixture root and create one task through the CLI. Record the returned IDs.
2. Start a real Codex `exec --ephemeral --json` session in the fixture. Provide only the task objective and work request. Its session must call `session_associate`, implement a partial feature, run the tests it claims, then call `checkpoint_update` with that same session ID or a clearly marked alias and matching harness/workspace. The checkpoint should contain the observed progress, a decision, the remaining next step, partial coverage, and file/commit references. Wait for the tool result with `status: saved` before that session exits. Do not submit a prepared checkpoint fixture.
3. Inspect the MCP call result and save receipt ID. Exit Codex completely. Wait for the 1-second idle grace, confirm the reported core PID has exited, then start a fresh CLI `task-briefing` request with the same explicit session association and record the new core identity and checkpoint ID. Confirm the loaded checkpoint is from the same project/task and all references are `unverified`.
4. Independently check each cited path/commit against the fixture and note whether it supports the particular claim. This does not promote the stored checkpoint.
5. Configure the fixture-local MCP server and warm the dedicated OpenCode loopback server using the commands below. Once the intended provider is available, start a fresh session on that server with only the task identity and neutral continuation prompt. Capture tool calls and the resulting diff locally.
6. Confirm OpenCode loaded through `task_briefing` over MCP, attributed its chosen next step to the loaded checkpoint, completed the predetermined step, and passed the fixture tests. Record source checks and diff. Remove temporary harness config, raw logs, and the temporary fixture/data directories after preserving sanitized evidence.

### Runnable synthetic fixture setup

From the Memories repository root, this creates a clean parser task and isolated store using only synthetic text. The `MEMORIES_REPO` and `MEMORIES_DATA_DIR` values are then used in both harness commands.

```sh
export MEMORIES_REPO="$(pwd)"
export FIXTURE_ROOT="$(mktemp -d /tmp/memories-stage3-fixture.XXXXXX)"
chmod 700 "$FIXTURE_ROOT"
export FIXTURE="$FIXTURE_ROOT/repo"
export MEMORIES_DATA_DIR="$FIXTURE_ROOT/data"
export PROJECT_ID="stage3-parser"
export TASK_ID="quoted-labels"
export CODEX_SESSION_ID="codex-stage3-fixture"
mkdir -m 700 "$FIXTURE" "$MEMORIES_DATA_DIR" "$FIXTURE_ROOT/evidence"
cd "$FIXTURE"
cat > package.json <<'EOF'
{"name":"continuity-label-fixture","private":true,"type":"module","scripts":{"test":"node test.mjs"}}
EOF
mkdir src
cat > src/labels.mjs <<'EOF'
export function parseLabels(input) {
  return input.split(',').map((label) => label.trim());
}
EOF
cat > test.mjs <<'EOF'
import assert from 'node:assert/strict';
import { parseLabels } from './src/labels.mjs';
assert.deepEqual(parseLabels('alpha, beta'), ['alpha', 'beta']);
console.log('1 baseline test passed');
EOF
npm test
git init -q
git config user.name 'Memories fixture'
git config user.email 'fixture@example.invalid'
git add package.json src/labels.mjs test.mjs
git commit -qm 'Initial synthetic label parser'
node --experimental-strip-types "$MEMORIES_REPO/src/cli.ts" register-project --data-dir "$MEMORIES_DATA_DIR" <<EOF
{"id":"$PROJECT_ID","name":"Synthetic label parser","gitRoot":"$FIXTURE"}
EOF
node --experimental-strip-types "$MEMORIES_REPO/src/cli.ts" task-create --data-dir "$MEMORIES_DATA_DIR" <<EOF
{"projectId":"$PROJECT_ID","id":"$TASK_ID","objective":"Extend the label parser while preserving existing behavior."}
EOF
```

Use the returned project/task IDs and exact fixture workspace in `session_associate` and `checkpoint_update`. The reviewed run used project `review-stage3-fixture`, task `review-doubled-quotes`, and session alias `codex-review-stage3`; its sanitized results are recorded below.

Codex can receive per-invocation MCP configuration through its `-c mcp_servers.<name>...` CLI overrides. A scoped invocation has this form:

```sh
codex exec --ignore-user-config --ephemeral --approve-for-me --json -C "$FIXTURE" \
  -c 'mcp_servers.memories.command="node"' \
  -c "mcp_servers.memories.args=[\"--experimental-strip-types\",\"$MEMORIES_REPO/src/mcp.ts\",\"--data-dir\",\"$MEMORIES_DATA_DIR\"]" \
  "$CODEX_PROMPT"
```

Set and run the actual scoped prompt as follows. This leaves the next step (quoted-field comma parsing) out of the OpenCode prompt:

```sh
export CODEX_PROMPT="Inspect the synthetic parser. Explicitly call session_associate with projectId $PROJECT_ID, taskId $TASK_ID, sessionId $CODEX_SESSION_ID, sessionAgent codex, workspace $FIXTURE. Implement decoding of doubled quotes inside quoted fields, add focused tests, and run npm test. Then call checkpoint_update with the same identity, partial coverage, source references for changed files, test result, and the remaining next step: make field splitting quote-aware so commas inside quoted fields are preserved. Wait for the saved receipt."
codex exec --ignore-user-config --ephemeral --approve-for-me --json -C "$FIXTURE" \
  -c 'mcp_servers.memories.command="node"' \
  -c "mcp_servers.memories.args=[\"--experimental-strip-types\",\"$MEMORIES_REPO/src/mcp.ts\",\"--data-dir\",\"$MEMORIES_DATA_DIR\"]" \
  "$CODEX_PROMPT" > "$FIXTURE_ROOT/evidence/codex-events.jsonl"
```

Codex's outer JSON event stream records the actual MCP call arguments and receipt. Keep that raw stream in `$FIXTURE_ROOT/evidence`, outside Git, then write only the sanitized evidence to the PR.

Configure the fixture and start a dedicated loopback server from the same shell. Keep the generated server password local to that shell. It protects the temporary OpenCode server and is separate from provider authentication.

```sh
cd "$FIXTURE"
opencode mcp add memories -- node --experimental-strip-types "$MEMORIES_REPO/src/mcp.ts" --data-dir "$MEMORIES_DATA_DIR"
export OPENCODE_SERVER_PASSWORD="$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
OC_URL=http://127.0.0.1:47620
opencode serve --hostname 127.0.0.1 --port 47620 > "$FIXTURE_ROOT/evidence/opencode-server.log" 2>&1 &
OC_PID=$!
for attempt in $(seq 1 30); do
  if opencode api --server "$OC_URL" GET /api/plugin --param "directory=$FIXTURE" \
    | node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{try{process.exitCode=JSON.parse(s).data.some(p=>p.id==="opencode.config.mcp"&&p.state.status==="active")?0:1}catch{process.exitCode=1}})'; then
    break
  fi
  sleep 1
done
for attempt in $(seq 1 30); do
  status=$(opencode mcp list --server "$OC_URL")
  printf '%s\n' "$status"
  if printf '%s\n' "$status" | rg -q 'memories\s+connected'; then
    break
  fi
  sleep 1
done
```

Proceed once the list shows `memories connected`. Use a fresh session on that same server after the intended provider is available.

```sh
opencode run --server "$OC_URL" --auto --format json --model opencode/deepseek-v4.1-flash-free \
  "Continue project $PROJECT_ID, task $TASK_ID. Explicitly call session_associate with a fresh sessionId opencode-stage3-fixture, sessionAgent opencode, and workspace $FIXTURE. Then call task_briefing over Memories MCP using that identity, follow the returned next step, implement it, and run the fixture tests. Do not use information from the earlier agent prompt." \
  > "$FIXTURE_ROOT/evidence/opencode-events.jsonl"
kill "$OC_PID"
unset OPENCODE_SERVER_PASSWORD
```

Do not export, inspect, or copy provider credentials as part of this experiment. If OpenCode reports expired provider authentication, the owner must renew the key in OpenCode Console and replace it in the OpenCode client or secret store; signing in again does not renew that key.

The OpenCode project config is temporary and must be removed before final fixture diff review. Exact CLI flags vary by installed release; record `codex --version` and `opencode --version`. Both harnesses start the production stdio adapter and share the same data root. A direct CLI briefing used to inspect durability must not be presented as the continuation agent's retrieval call.

## Recorded Issue #19 experiment

### Successful real handoff

A fresh synthetic label parser started at fixture commit `426b92b`. Codex CLI 0.172.0 associated `codex-stage3-fixture`, implemented doubled-quote decoding, passed three assertions, and used production MCP `checkpoint_update` to save `cp_ed713b211da085f7aee113bd`. After Codex exited, a fresh CLI core (`c32f2426-9b06-407d-a6bd-834d54e1b4dd`) reloaded the receipt and its two source references.

OpenCode v2.3.0 connected to the same production adapter and data root using the loopback setup above and explicit model `opencode/deepseek-v4.1-flash-free`. A fresh run received the task identity and neutral continuation instructions. Its actual MCP `session_associate` and `task_briefing` calls succeeded for `stage3-parser/quoted-labels` and returned the Codex checkpoint. OpenCode then added quote-aware comma splitting, retained doubled-quote decoding and empty fields, and saved completion checkpoint `cp_6668e5182f236f24a9685940`.

The fixture diff and tests support the cited parser and assertion files (`src/labels.mjs` and `test.mjs`). All seven fixture assertions and `git diff --check` passed. A CLI briefing for `other-task` under the same OpenCode association was rejected. Stored references remain `unverified`. The default-provider invocation had failed earlier with HTTP 401. The explicit Flash Free run succeeded without credential changes. No no-packet control was run.

### Second review discovery probe

With OpenCode v2.3.0, a fixture-local config and isolated XDG directories, standalone listing and the cold loopback server both initially listed zero MCP servers. Calling `GET /api/plugin` for the fixture directory on that loopback server showed `opencode.config.mcp` active. Listing MCP servers on the same server then returned `✓ memories connected`. This probe used the production Memories stdio adapter and made no provider request. The [upstream CLI readiness fix](https://github.com/anomalyco/opencode/pull/65233) describes the same plugin startup behavior. The subsequent real coding-agent run used the explicitly selected model above.

### Review regression run (2026-12-02)

Fresh fixture commit: `a989b89d4e8374586946eb2690eb7d9565bbf9d2`; project `review-stage3-fixture`; task `review-doubled-quotes`; isolated data root `/tmp/memories-issue19-review.czIFga/data`. A real `codex exec --ignore-user-config --ephemeral --approve-for-me --json` process invoked the production `src/mcp.ts` MCP server. Its actual `session_associate` call used alias `codex-review-stage3`, harness `codex`, and workspace `/tmp/memories-issue19-review.czIFga/repo`. Codex implemented doubled-quote decoding, added three assertions (four fixture tests total), and ran `npm test` plus `git diff --check`, both passing. Its actual `checkpoint_update` returned `status: saved` and receipt `cp_03b2dd004af2edd4e9be607c`; details recorded the remaining next step (quote-aware comma splitting). Both source references (`src/labels.mjs`, `test.mjs`) remained `unverified`. A subsequent CLI `task-briefing` through a fresh core (`247a8467-946b-4c62-997a-6e66eea4efc9`, PID `1097899`) returned that receipt with attribution, source references, and next-step details; `task-load` from another fresh CLI core (`fabd4470-4d6c-458e-b286-c34e8aac94e4`, PID `1098067`) returned the same checkpoint. This verifies durable persistence and source-linked loading. The local `npm test` output from Codex was `4 fixture tests passed`; fixture diff had only `src/labels.mjs` and `test.mjs` changes.

OpenCode config discovery was checked independently of provider authentication. OpenCode `v2.3.0` wrote the fixture-local `opencode.json` via `opencode mcp add`. `opencode debug config --standalone` listed that exact file and the `memories` server command, but both `opencode mcp list --standalone` and `opencode mcp list` returned `No MCP servers configured`. A real fresh `opencode run --standalone --auto --format json` then stopped before any MCP call with HTTP 401 `api_key_expired`: create a new API key in OpenCode Console and replace it in the OpenCode client or secret store; signing in again will not renew the key. No credential was accessed or changed. OpenCode has not loaded the checkpoint or continued the task, so the real cross-agent acceptance criterion remains incomplete. No SDK client was used as substitute evidence.

On Linux x86_64 with Node.js `v24.21.0`, Codex CLI `0.172.0`, and OpenCode `v2.3.0`, the synthetic label-parser fixture began at commit `a989b89d4e8374586946eb2690eb7d9565bbf9d2`. Codex used the actual MCP adapter, explicitly associated local alias `codex-real-origin-issue19` with task `issue19-label-handoff`, implemented quoted commas and focused tests, then saved checkpoint `cp_fe2aace46a00f86215cbc28c`. Codex's JSON event stream reported native thread ID `01a23340-84d4-7861-ab81-aff695ae9224`; that ID was only available to the outer CLI event recorder, not the active tool call, so the checkpoint uses the clearly documented local alias. The completed `checkpoint_save` was at event 16 before `turn.completed` at event 18. The receipt was `saved`, partial, attributed to Codex and the fixture worktree, and its `src/labels.mjs` reference remained `unverified`. The fixture's five tests passed, and `git diff --check` passed.

The task objective was intentionally generic. The checkpoint recorded that leading `@` is ordinary label text and must be preserved, with doubled-quote decoding as the next step. An independent source check found the cited file in the fixture and the passing tests cover quoted commas, whitespace, empty fields, and `@` preservation. No Codex transcript or event log is committed.

The shared core identity observed before Codex was `b31f0177-1c3e-4db5-bd2d-3895ac9da378` (PID `386357`). After Codex exited, the identity observer disconnected; the old PID exited. A fresh CLI briefing started core `8de7e4b9-ee3e-44ad-95ec-e32ab5969962` (PID `389023`) and loaded the saved checkpoint from the same project/task.

OpenCode was launched as a fresh real CLI process with the fixture project config and neutral continuation prompt. It exited before making an MCP call because the configured provider returned HTTP 401 `api_key_expired`. `opencode mcp list` also reported no configured servers on this installed version despite `opencode debug config` listing the fixture config. This does not demonstrate OpenCode loading or completing the task. No credential was read, copied, or changed. A working provider and verified OpenCode MCP discovery are needed for owner acceptance. No SDK client was substituted for that missing evidence.

An optional no-packet control can use a copy of the post-Codex fixture and the same neutral prompt without MCP context. Report the result as a bounded comparison only; a single pair does not establish general transfer quality.

## Boundaries

The accepted shared core currently supports Linux only. Data-root isolation is per configured root and OS user, not per same-user process. The workflow persists explicit agent-authored checkpoints. It does not ingest native transcripts, guarantee source correctness, or claim general cross-agent performance from one handoff.
