# Stage 4 — explicit checkpoint extraction

M2.1 adds one global Codex CLI executor and a durable single-worker queue to the Linux shared core. Extraction is an explicit operation on one saved checkpoint. It does not change checkpoint save/update semantics, run automatically during capture, promote claims, modify normal task briefings, or reconcile conflicting records.

## Consent and configuration

External inference is disabled when no executor setting exists. Configure one provider adapter, exact model name, and the data categories allowed to leave the machine:

```sh
node --experimental-strip-types src/cli.ts executor-configure --input - <<'JSON'
{"provider":"codex-cli","model":"<owner-selected-model>","consentCategories":["checkpoint-text","source-reference-metadata","repository-source-files"],"enabled":true}
JSON
```

The configuration is global to the user data root. There is no per-project override or provider fallback. Its version covers the `codex-cli` adapter, exact model string, and sorted data categories; it is checked at the synchronized provider-spawn boundary and on retry. Disabling the executor blocks new enqueue and retry operations; queued work whose consent changed becomes `review-required` without inference. Revocation terminates and drains an in-flight process group; if cleanup cannot be confirmed, the core refuses more work.

The `codex-cli` adapter delegates authentication to the already configured Codex CLI. Memories does not inspect, copy, log, or modify credentials. It pins `--model` to the consented model, ignores user/project Codex configuration and rules, runs ephemerally, and does not expose Memories MCP tools to the extraction session. Tools execute under Codex's named `memories-extraction` permission profile, with filesystem reads limited to the minimal runtime and exact snapshot, no writes, no tool network access, and an empty inherited shell environment except safe runtime paths. A real sandbox preflight runs before provider invocation and fails closed if the installed Codex/Linux sandbox cannot apply this policy. The Codex parent still performs the provider call using its configured authentication; this does not claim hostile same-user isolation.

## Input, redaction, and read-only boundary

Only these categories can be approved:

- `checkpoint-text`: the selected checkpoint summary, details, and coverage notes.
- `source-reference-metadata`: safe source reference and kind labels.
- `repository-source-files`: contents of explicitly referenced `file` sources that pass local checks.

Source-file collection rejects absolute paths, traversal, dotfiles, symlinks, non-regular files, and names matching common credential/private-key patterns. It reads at most 20 files, 8,000 bytes per file, and sends no more than 24,000 UTF-8 bytes of structured input. Missing, unsafe, oversized, or excluded sources remain unavailable; they are never fabricated. File and checkpoint text receive best-effort redaction for common private keys, API tokens, authorization headers, credential URLs, and credential-like assignments. Redaction is not a complete secret detector; review checkpoint content before consent and keep source references narrow.

Repository-source-files consent requires source-reference-metadata consent; checkpoint-only inference is supported. When files are approved, the worker resolves the checkpoint's recorded workspace and requires it to be the registered root or a verified linked worktree. Symlinked path components are rejected. Hashes describe redacted current-worktree contents and carry an explicit unverified provenance label; they are not historical checkpoint evidence. Only allowed, redacted files are copied into a private per-attempt snapshot. The original repository, data root, home directory, and Memories IPC socket are outside the tool sandbox's readable roots. Codex's enforced sandbox supplies the tool boundary; file modes and prompt wording are additional safeguards. Linux is the tested platform.

Raw Codex event output and stderr are discarded and event stdout is capped while streaming. The structured last message is checked as a regular non-symlink file, watched against the 32,000-byte limit during execution, and bounded again before reading; it is validated with Zod and the generated output schema. Temporary attempt directories are removed after success, failure, timeout, or recovery. Persisted proposals and minimal redacted status/byte records remain until explicitly deleted; original checkpoints are retained.

## Queue operations

Enqueue only after the checkpoint has a durable `saved` receipt. Use a fresh idempotency key for each deliberate request:

```sh
node --experimental-strip-types src/cli.ts extraction-enqueue --input - <<'JSON'
{"projectId":"<project-id>","taskId":"<task-id>","checkpointId":"<checkpoint-id>","idempotencyKey":"<unique-request-key>"}
JSON
```

The response is durable only after the SQLite transaction commits. A same-scope repeat with the same key and same checkpoint/configuration returns the original job even when the queue is full. A different checkpoint or consent configuration conflicts; the same key in another scope is independent. Capacity is checked atomically with insertion and limits queued/running work to 100 jobs.

Inspect a job and its attempts/proposal through CLI or MCP `extraction_inspect`:

```sh
node --experimental-strip-types src/cli.ts extraction-inspect --input - <<'JSON'
{"projectId":"<project-id>","taskId":"<task-id>","jobId":"<job-id>"}
JSON
```

Statuses are `queued`, `running`, `completed`, `failed`, and `review-required`. `completed` means a validated proposal was durably committed. Its proposal status is always `proposed-unverified`; it is never injected into the M1 task briefing. Attempts report bounded input/output byte counts; actual provider token/cost telemetry is unavailable. No marginal token savings are inferred from aggregate agent telemetry.

Only `failed` or `review-required` jobs can be explicitly retried, at most three attempts, and only if the same provider/model/data consent is still enabled:

```sh
node --experimental-strip-types src/cli.ts extraction-retry --input - <<'JSON'
{"projectId":"<project-id>","taskId":"<task-id>","jobId":"<job-id>"}
JSON
```

MCP provides the same explicit retry operation. A retry can repeat provider-side inference if an earlier attempt had uncertain external effects; exactly-once inference is not claimed.

To delete stored proposal text while retaining the job audit record and originating checkpoint:

```sh
node --experimental-strip-types src/cli.ts extraction-delete --input - <<'JSON'
{"projectId":"<project-id>","taskId":"<task-id>","jobId":"<job-id>"}
JSON
```

## Evidence contract

Every proposal stores the exact originating checkpoint ID. Each attempt persists the exact redacted reference manifest supplied to that invocation, including whether file content was included and its hash/provenance. Claim references must match this manifest; missing, excluded, or metadata-only sources cannot support `observed`. Reference-free or metadata-only claims need claim-level uncertainty, and `observed` requires included source content. A path/reference or hash is provenance metadata, not proof of truth. The extractor must keep competing reports separate, carry partial/interrupted coverage forward, mark checkpoint-reported statements `reported`, and preserve unresolved or unsupported matters as uncertainties. All claims remain proposed-unverified; no promotion, conflict resolution, supersession, or knowledge injection occurs.

The deterministic synthetic integration fixture includes two contradictory benchmark values and a pending validation step. It verifies that both reported values survive, the proposal remains `proposed-unverified`, `.env` content is excluded, and the source repository remains unchanged. A separate regression invokes the actual installed Codex sandbox runner with the same permission profile and overrides as production: the approved snapshot is readable, while sibling/original files and snapshot writes are denied. This does not prove factual correctness or model reliability.

An owner-authorized live synthetic run with Codex CLI 0.172.0 and model `gpt-6-luna` completed: the proposal retained both reported values, remained `proposed-unverified`, recorded 1,047 input bytes and 2,409 output bytes, and left the source tree unchanged. An earlier repeat run hit the 180-second executor timeout before returning a proposal. Provider token/cost telemetry was unavailable. The opt-in live test is supplemental and provider latency is variable; the deterministic fake-executor suite is the reproducible lifecycle acceptance check and the actual Codex sandbox test is the isolation evidence. The earlier direct write-prompt experiment emitted no shell command and is not counted as sandbox-denial evidence.

## Lifecycle and recovery

The shared core owns one worker across all projects. It commits a claim and attempt identity before starting a separate runner; the runner waits until its PID and boot-scoped Linux process identity are durably recorded. Recovery refuses to signal a reused PID. A confirmed different boot means the recorded process group is no longer running and is not signalled. When the saved leader is missing or its ownership cannot be established while group members remain, recovery fails closed, leaves those processes untouched, and directs the owner to inspect them and restart Memories after they exit. The runner and Codex child share one process group, and the runner holds a SQLite executor lock for the full subprocess lifetime. Recovery rechecks boot and leader identity before SIGKILL escalation. Timeout, shutdown, revocation, and recovery terminate and verify an owned group before clearing ownership or accepting another attempt. On startup, a replacement core recovers recorded orphan groups, acquires that lock, changes interrupted attempts to `review-required`, removes temporary input/output files, and only then accepts work. If cleanup, identity, or the lock cannot be confirmed, startup/worker execution fails closed. Queued jobs survive restart; running work is not replayed automatically. After provider spawn, failure/timeout has uncertain external effects and requires explicit review/retry.

At most 100 jobs may be queued/running. Execution is bounded to 180 seconds, one active Codex process group, 64,000 bytes of stdout, and 32,000 bytes of structured output. The worker drains accepted work before idle shutdown. Normal reads and checkpoint writes continue while the external process runs. Proposal deletion is a logical SQLite deletion; prior content may remain in WAL files, free pages, backups, or filesystem snapshots until rotated/checkpointed by SQLite or host retention. It is not secure erase. These limits and process supervision are Linux-only; hostile same-user processes and non-Linux behavior are unsupported.

## Reproducible validation

The deterministic full suite passed: 61 passed, 0 failed, and 1 opt-in live test skipped. Recovery regressions cover matching live leader cleanup, fail-closed refusal for surviving members after the leader is reaped, reused PID refusal, different-boot no-signal behavior, and core-crash cleanup. The legacy output-limit failure was a pre-existing test-fixture timing issue: `src/extraction.ts` and the original test were unchanged from `origin/main`; the fixture flooded output after a fixed 100 ms delay rather than waiting for its grandchild to be ready, and `kill(pid, 0)` treated zombies as alive. The test now synchronizes on a readiness marker and distinguishes zombies from running processes while retaining the cleanup assertion. Its isolated run passed on both `origin/main` and the prior PR head; the updated full suite also passes. `npm run check`, `npm run build`, `npm run db:check`, `npm run db:generate` (no pending schema changes), and `git diff --check` passed. No live inference was run for this review fix. The live synthetic test is supplemental and requires explicit owner authorization before running:

```sh
MEMORIES_LIVE_EXECUTOR_MODEL=gpt-6-luna \
MEMORIES_LIVE_EXECUTOR_AUTHORIZED=1 \
npm run test:live-extraction
```

The recorded authorized live run used Codex CLI 0.172.0 and completed with a proposed-unverified result. Provider latency and token/cost telemetry are not guaranteed.

## Unsupported cases

- Automatic checkpoint capture, automatic enqueue, native compaction, and M2.2 are not implemented.
- There is no provider fallback, per-project provider selection, multi-user permission boundary, cross-platform process supervision, claim verification, promotion, or reconciliation.
- Only safe, explicitly referenced regular files are copied; URLs, commits, sessions, tickets, unreferenced repository content, and excluded files are metadata only or unavailable.
- Source existence, schema validity, and model `observed` labels do not independently establish factual correctness.
- External inference can have provider-side effects or cost before a crash; retry is at-least-once and always explicit.
