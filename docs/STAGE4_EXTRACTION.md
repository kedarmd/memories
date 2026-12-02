# Stage 4 — explicit checkpoint extraction

M2.1 adds one global Codex CLI executor and a durable single-worker queue to the Linux shared core. Extraction is an explicit operation on one saved checkpoint. It does not change checkpoint save/update semantics, run automatically during capture, promote claims, modify normal task briefings, or reconcile conflicting records.

## Consent and configuration

External inference is disabled when no executor setting exists. Configure one provider adapter, exact model name, and the data categories allowed to leave the machine:

```sh
memories executor-configure --input - <<'JSON'
{"provider":"codex-cli","model":"<owner-selected-model>","consentCategories":["checkpoint-text","source-reference-metadata","repository-source-files"],"enabled":true}
JSON
```

The configuration is global to the user data root. There is no per-project override or provider fallback. The consent version is copied onto accepted jobs and checked again before every attempt and retry. Disabling the executor blocks new enqueue and retry operations; queued work whose consent changed becomes `review-required` without inference.

The `codex-cli` adapter delegates authentication to the already configured Codex CLI. Memories does not inspect, copy, log, or modify credentials. The executor ignores normal user Codex configuration and project-specific configuration in its isolated source snapshot, runs ephemerally, and does not expose Memories MCP tools to the extraction session.

## Input, redaction, and read-only boundary

Only these categories can be approved:

- `checkpoint-text`: the selected checkpoint summary, details, and coverage notes.
- `source-reference-metadata`: safe source reference and kind labels.
- `repository-source-files`: contents of explicitly referenced `file` sources that pass local checks.

Source-file collection rejects absolute paths, traversal, dotfiles, symlinks, non-regular files, and names matching common credential/private-key patterns. It reads at most 20 files, 8,000 bytes per file, and sends no more than 24,000 UTF-8 bytes of structured input. Missing, unsafe, oversized, or excluded sources remain unavailable; they are never fabricated. File and checkpoint text receive best-effort redaction for common private keys, API tokens, authorization headers, credential URLs, and credential-like assignments. Redaction is not a complete secret detector; review checkpoint content before consent and keep source references narrow.

The worker copies only allowed, redacted file contents into a private per-attempt snapshot under the data root. It passes that snapshot, not the registered repository, as Codex's working directory. Snapshot files are mode `0400`; directories are mode `0500`; Codex runs with `--sandbox read-only`. The original repository is not writable or mounted as the executor's workspace. The actual Codex CLI process uses its normal provider authentication, so this remains a same-OS-user boundary rather than hostile same-user isolation. Linux is the only tested platform.

Raw Codex event output and stderr are discarded. The structured last message is capped at 32,000 bytes, validated with Zod and the generated output schema, then the temporary attempt directory is removed. A core restart removes temporary directories belonging to interrupted attempts. Persisted proposals and minimal redacted status/byte records remain until explicitly deleted; original checkpoints are retained.

## Queue operations

Enqueue only after the checkpoint has a durable `saved` receipt. Use a fresh idempotency key for each deliberate request:

```sh
memories extraction-enqueue --input - <<'JSON'
{"projectId":"<project-id>","taskId":"<task-id>","checkpointId":"<checkpoint-id>","idempotencyKey":"<unique-request-key>"}
JSON
```

The response is durable only after the SQLite transaction commits. A same-scope repeat with the same key and same checkpoint/configuration returns the original job. A different checkpoint or consent configuration conflicts; the same key in another scope is independent.

Inspect a job and its attempts/proposal through CLI or MCP `extraction_inspect`:

```sh
memories extraction-inspect --input - <<'JSON'
{"projectId":"<project-id>","taskId":"<task-id>","jobId":"<job-id>"}
JSON
```

Statuses are `queued`, `running`, `completed`, `failed`, and `review-required`. `completed` means a validated proposal was durably committed. Its proposal status is always `proposed-unverified`; it is never injected into the M1 task briefing. Attempts report bounded input/output byte counts; actual provider token/cost telemetry is unavailable. No marginal token savings are inferred from aggregate agent telemetry.

Only `failed` or `review-required` jobs can be explicitly retried, at most three attempts, and only if the same provider/model/data consent is still enabled:

```sh
memories extraction-retry --input - <<'JSON'
{"projectId":"<project-id>","taskId":"<task-id>","jobId":"<job-id>"}
JSON
```

MCP provides the same explicit retry operation. A retry can repeat provider-side inference if an earlier attempt had uncertain external effects; exactly-once inference is not claimed.

To delete stored proposal text while retaining the job audit record and originating checkpoint:

```sh
memories extraction-delete --input - <<'JSON'
{"projectId":"<project-id>","taskId":"<task-id>","jobId":"<job-id>"}
JSON
```

## Evidence contract

Every proposal stores the exact originating checkpoint ID. Claim-level source references must match source references stored on that checkpoint; unsupported references reject the whole proposal. A path/reference is provenance metadata, not proof of truth. The extractor must keep competing reports separate, carry partial/interrupted coverage forward, mark checkpoint-reported statements `reported`, and preserve unresolved or unsupported matters as uncertainties. An unvalidated correction is never upgraded to `observed` or `verified` merely because the model proposed it. No promotion, conflict resolution, supersession, or knowledge injection occurs.

The deterministic synthetic integration fixture includes two contradictory benchmark values and a pending validation step. It verifies that both reported values survive, that the proposal remains `proposed-unverified`, that a fake Codex executable cannot write to its read-only source snapshot, that `.env` content is excluded, and that the source repository remains unchanged. It does not prove factual correctness or model reliability.

An owner-authorized live synthetic run with Codex CLI 0.172.0 and model `gpt-6-luna` completed once: the proposal retained both reported values, remained `proposed-unverified`, recorded 956 input bytes and 1,144 output bytes, and left the source tree unchanged. A repeat run later hit the 180-second executor timeout before returning a proposal. Provider token/cost telemetry was unavailable. The opt-in live test is supplemental and provider latency is variable; the deterministic fake-executor suite is the reproducible acceptance check. A separate direct write-probe prompt did not emit a shell command, so it is not counted as sandbox-denial evidence. The deterministic fake-executor test is the evidence that the read-only snapshot rejects writes.

## Lifecycle and recovery

The shared core owns one worker across all projects. It commits a claim and attempt identity before starting a separate runner. The runner holds a SQLite executor lock for the full subprocess lifetime. On startup, a replacement core terminates any recorded orphan runner, acquires that lock, changes interrupted attempts to `review-required`, removes their temporary input/output files, and only then accepts work. If the lock is still held or runner identity cannot be confirmed, startup fails closed. Queued jobs survive restart; running work is not replayed automatically.

At most 100 jobs may be queued/running. Execution is bounded to 180 seconds, one active Codex subprocess, 64,000 bytes of stdout, and 32,000 bytes of structured output. The worker drains accepted work before idle shutdown. Normal reads and checkpoint writes continue while the external process runs. These limits and process supervision are Linux-only; hostile same-user processes and non-Linux behavior are unsupported.

## Unsupported cases

- Automatic checkpoint capture, automatic enqueue, native compaction, and M2.2 are not implemented.
- There is no provider fallback, per-project provider selection, multi-user permission boundary, cross-platform process supervision, claim verification, promotion, or reconciliation.
- Only safe, explicitly referenced regular files are copied; URLs, commits, sessions, tickets, unreferenced repository content, and excluded files are metadata only or unavailable.
- Source existence, schema validity, and model `observed` labels do not independently establish factual correctness.
- External inference can have provider-side effects or cost before a crash; retry is at-least-once and always explicit.
