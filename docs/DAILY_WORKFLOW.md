# Linux daily workflow

Memories runs a shared core on demand. Codex and OpenCode can use the same database through the Memories MCP server. The default data root is `~/.local/share/memories`, with the [standard data-root overrides](STAGE1_CLI.md#data-location).

## Set up

From a stable checkout with Node.js 22 or newer, preview and apply the installation.

```sh
npm ci
bin/memories install all
bin/memories install all --apply
```

Use `codex` or `opencode` in place of `all` to install for one harness. Review the paths in the preview before applying, then restart the configured harnesses. The launcher at `~/.local/bin/memories` uses this checkout. Keep the checkout available and add `~/.local/bin` to your shell's path.

If you pass `--data-dir DIR` during installation, export `MEMORIES_DATA_DIR=DIR` when using the CLI so it connects to the same core as MCP. Use the same data root when removing the managed entries.

```sh
memories disable opencode
memories disable opencode --apply
memories uninstall
memories uninstall --apply
```

Disable removes the selected harness integration and leaves the CLI available. Uninstall removes both integrations and the launcher. Both preserve the data root and checkpoint history. The installer treats an exact match for its OpenCode MCP entry or Codex hook as managed, including if you originally placed it there by hand. Preview removal to see the affected files. If an I/O error interrupts installation after some files were updated, correct the error and repeat the command. Existing symlinked configuration paths and multiple OpenCode global configuration files need manual setup.

On OpenCode v2.3.0, a cold automation server may report zero MCP servers before its config plugin starts. From the project directory, query `opencode api --server "$OC_URL" GET /api/plugin --param "directory=$PWD"` and retry `opencode mcp list --server "$OC_URL"` once `opencode.config.mcp` is active. For a local trial, use the [password-protected loopback setup](STAGE3_CONTINUITY.md#real-codex-to-opencode-walkthrough).

## Start, save, compact, and resume

| Goal | Skill | What you supply |
| --- | --- | --- |
| Start or associate a task | `memories-start` | Project, task objective or existing task ID |
| Save progress | `memories-save` | Any decisions, blockers or next steps missing from the active conversation |
| Prepare a continuation | `memories-compact` | The active task to checkpoint |
| Continue in a fresh session | `memories-resume` | The exact project and task IDs from the handoff |

In Codex, mention a skill as `$memories-start`. In OpenCode, ask it to use the `memories-start` skill. The other three skills follow the same pattern.

Save after meaningful progress or before you stop work. Keep the project and task IDs from the saved receipt. To switch harnesses, open a new session in the checkout and invoke the resume skill with those two IDs. A fresh session gets its own association and a bounded briefing. Check the briefing's coverage and truncation fields, and verify relevant claims against source before acting on them.

For MCP connectivity or skill discovery problems, the [continuity CLI](STAGE3_CONTINUITY.md#cli-example) uses the same database and association checks. Use `checkpoint-update` for a session-attributed manual save. Retry an uncertain receipt with the original dedupe key. The checkpoint is saved only once the core returns a saved receipt. Extraction uses a [separate explicit action and consent](STAGE4_EXTRACTION.md#consent-and-configuration).

The portable compact flow saves a continuation checkpoint, confirms it appears in a scoped briefing, and gives you the project and task IDs for a fresh session. Keep the current session open if either operation fails.

## Optional lifecycle capture

Preview `memories install all --capture` and repeat it with `--apply` to install lifecycle adapters. Review and trust the Codex hook through the harness before relying on it. Use `memories disable all --capture --apply` to remove the adapters while keeping MCP and the skills.

Manual save works with a native session ID or a local alias. Lifecycle capture requires the native session ID and an exact match with an explicitly associated task, harness, and workspace. It uses only the checkpoint fields you approve for staging. Keep confidential content out of drafts and out of checkpoints you plan to load into a provider-backed session.

Stage a draft by supplying the [checkpoint update fields](STAGE3_CONTINUITY.md#cli-example) without `dedupeKey` and with `"approved": true`. Use the same data root as the harness integration.

```sh
node --experimental-strip-types src/capture.ts stage < draft.json
```

A staged draft is pending. Use the manual save skill when you need a receipt before closing, when a lifecycle event is missed, or when the session uses an alias. Capture is local and does not enqueue extraction. Repeated delivery of the same draft returns the original checkpoint. Drafts remain in the private data root after delivery or adapter removal. To delete a draft, supply its `sessionId` and `sessionAgent` to the discard command. Discard affects future deliveries. A delivery that already read the draft may finish. If a save is unconfirmed, check the task briefing before saving manually.

```sh
node --experimental-strip-types src/capture.ts discard < session.json
```
