# Linux daily workflow

Memories runs a shared core on demand. Codex and OpenCode can use the same database through the Memories MCP server. The default data root is `~/.local/share/memories`, with the [standard data-root overrides](STAGE1_CLI.md#data-location).

## Set up

Install the Linux x64 package with Node.js 22.6.0 or newer. From a checkout before an npm release, create and install its local archive:

```sh
npm ci
npm pack
npm install --global ./memories-0.3.0.tgz
memories install all
memories install all --apply
```

`npm pack` builds the browser assets and includes the runtime, migrations, skills, and adapters. The global install provides the `memories` command. This local archive workflow does not publish a release. Use `codex` or `opencode` in place of `all` to install for one harness. Review the paths in the preview before applying, then restart the configured harnesses.

If you pass `--data-dir DIR` during installation, the installed launcher remembers that root for CLI and capture commands when `MEMORIES_DATA_DIR` is unset. An explicit `MEMORIES_DATA_DIR` still overrides the installed default. Disable and uninstall read the recorded root from `~/.local/bin/memories-install.json`, so use the same home and configuration environment used during installation.

## Register and manage projects

From a Git repository (including a nested directory), run `memories register-project` in a terminal. Memories detects the canonical Git root, suggests an editable project ID and display name, and asks before saving. Cancel, EOF, or Ctrl+C before confirmation leaves the registry unchanged. For automation, the existing JSON stdin and `--input FILE` forms remain available:

```sh
printf '%s\n' '{"id":"memories","name":"Memories","gitRoot":"/absolute/path/to/memories"}' | memories register-project
memories register-project --input project.json
memories projects
memories projects --archived
printf '%s\n' '{"projectId":"memories","name":"Memories tools","branch":"main"}' | memories project-update
printf '%s\n' '{"projectId":"memories"}' | memories project-archive --confirm
printf '%s\n' '{"projectId":"memories"}' | memories project-restore
```

For an archived legacy root without stored Git identity evidence, run `memories project-restore-preview --input scope.json`, review its `identityStatus` and current root, then pass the returned `identity` as `expectedIdentity` in the `project-restore` JSON. This confirms only the current repository and does not establish historic identity.

Project updates can change a display name, local repository path, and/or configured branch. A proposed root must resolve to the same verifiable Git common directory; a different or uninspectable identity is rejected. Before a root change, queued/running work must finish. Confirming a root change invalidates active session associations and revokes that project's repository-source consent. Archive is reversible and retains tasks, checkpoints, documentation and evidence. It removes active session associations and repository-source consent, and refuses to proceed while extraction or refresh work is queued or running; wait for those jobs to finish or fail, inspect them, then retry. Archived history is readable in the browser, while new project-scoped writes and inference remain blocked until restore. Restore does not resume jobs or restore provider consent.

Root changes and archive/restore advance a project lifecycle version. Session capture drafts carry the version from their task briefing, so a draft staged before a transition cannot be delivered after reassociation. For session-attributed `checkpoint-save` or `checkpoint-update` calls after a transition, request a fresh task briefing and include its `lifecycleVersion`; older requests without that version are rejected. Ordinary active projects at lifecycle version zero keep the existing input contract.

In the browser, use **Add project** to inspect a local repository directory, review the resolved Git root, suggested identity and optional branch, then confirm. Confirmation is bound to that exact repository identity and is rejected if the path changes while you review it. The optional first refresh is local-only. Project settings validates the root and branch before presenting the consequences for confirmation and rejects a stale preview if project settings changed meanwhile. Use **Archived** in the selector to inspect or restore saved project history. Restore rechecks repository identity; for an older registration without identity evidence it asks you to confirm the current repository while clearly leaving its historic identity unverified.

### Upgrade from a checkout installation

Before replacing an earlier checkout install with the npm package, run the old installer's uninstall command while that checkout and its original home/configuration environment are still available. This removes only entries the old installer recorded as its own and preserves the database. Then install the package and register the same custom data root again:

```sh
# Run from the previous checkout (or through its still-installed launcher).
./bin/memories uninstall --apply

npm install --global ./memories-0.3.0.tgz
memories install all --capture --data-dir "$HOME/.local/share/memories" --apply
```

The package deliberately does not adopt or rewrite absolute paths left by a checkout install. Running the new installer's `install` before the old installer's `uninstall` reports those paths as conflicts. The canonical installer state stays at `~/.local/bin/memories-install.json`, so a package command installed elsewhere still selects the recorded data root. Harness MCP configuration uses the explicit data-root argument. Reinstalling is idempotent; disable/uninstall preserve the data root. If the package manager owns the global `memories` symlink, `memories uninstall --apply` leaves that command in place; remove the package separately with `npm uninstall --global memories` when desired.

```sh
memories disable opencode
memories disable opencode --apply
memories uninstall
memories uninstall --apply
```

Disable removes the selected harness integration and leaves the CLI available. `memories uninstall` removes both integrations and the managed launcher; `npm uninstall --global memories` removes the package command. Both preserve the data root and checkpoint history. The installer records which exact MCP, hook, skill, and launcher entries it created. Exact pre-existing entries remain user-owned and survive disable or uninstall. A conflicting launcher or modified managed asset stops the operation for review. If an I/O error interrupts a multi-file apply, some created entries may remain without ownership recorded. Inspect the preview and configuration before retrying or removing those entries. Symlinked Codex and OpenCode configuration directories are supported: the installer resolves the configured directory to its canonical location, previews the actual files it will edit, and preserves the directory symlink. Symlinked targets must be owned by the current user and not writable by group or others. Individual configuration-file symlinks, symlinked nested managed directories, and multiple OpenCode global configuration files still require manual setup. If a configured directory moves or a symlink is retargeted after installation, restore or explicitly select the original directory before disabling or uninstalling.

On OpenCode v2.3.0, a cold automation server may report zero MCP servers before its config plugin starts. From the project directory, query `opencode api --server "$OC_URL" GET /api/plugin --param "directory=$PWD"` and retry `opencode mcp list --server "$OC_URL"` once `opencode.config.mcp` is active. For a local trial, use the [password-protected loopback setup](STAGE3_CONTINUITY.md#real-codex-to-opencode-walkthrough).

## Start, save, compact, and resume

| Goal | Skill | What you supply |
| --- | --- | --- |
| Start or associate a task | `memories-start` | Project, task objective or existing task ID |
| Save progress | `memories-save` | Any decisions, blockers or next steps missing from the active conversation |
| Prepare a continuation | `memories-compact` | The active task to checkpoint |
| Continue in a fresh session | `memories-resume` | The exact project and task IDs from the handoff |

In Codex, mention a skill as `$memories-start`. In OpenCode, ask it to use the `memories-start` skill. The other skills follow the same pattern.

### Identity and task switching

Memories identifies a task by its project and task IDs. Changing Git branches leaves the session's task association in place. When creating a task, use the ID returned by Memories. Repeating an objective in the same project can return an existing task ID.

A session has one active association. It records the project ID, task ID, session ID, harness, and absolute workspace path. Use the native session ID when available and accepted. For manual saves, the start skill can create a local alias and reuse it for the session.

Save after meaningful progress and before switching away from a task. To switch tasks in the same session, run `memories-start` with the destination project and task IDs. Check the confirmed association before saving new work. The result includes the previous task ID when switching and the previous project ID when changing projects. New checkpoints use the active association. Earlier checkpoints retain their original attribution.

To continue the same task in another harness, open a fresh session in the checkout and invoke `memories-resume` with the exact project and task IDs from the handoff. The fresh session gets its own association and a bounded briefing. Check the briefing's coverage and truncation fields, and verify relevant claims against source before acting on them.

For MCP connectivity or skill discovery problems, the [continuity CLI](STAGE3_CONTINUITY.md#cli-example) uses the same database and association checks. Use `checkpoint-update` for a session-attributed manual save. Retry an uncertain receipt with the original dedupe key. The checkpoint is saved only once the core returns a saved receipt. Extraction uses a [separate explicit action and consent](STAGE4_EXTRACTION.md#consent-and-configuration).

The portable compact flow saves a continuation checkpoint, confirms it appears in a scoped briefing, and gives you the project and task IDs for a fresh session. Keep the current session open if either operation fails.

### Troubleshooting scope and receipts

| Symptom | What to do |
| --- | --- |
| Error message names an unknown project, task, or mismatched association | Check the IDs and workspace, then explicitly associate the session with the intended task. |
| Manual save returns no `saved` receipt | Check the briefing and retry the original payload with the same dedupe key. A committed retry returns the existing record. |
| Lifecycle save is unconfirmed | Look for the attributed lifecycle checkpoint in the briefing. Save manually if the checkpoint is absent and you need a receipt now. |

## Refresh and search project knowledge

Install or update the managed skills, then ask for `memories-refresh` with the registered project ID. When configuring for the first time, supply the intended local primary branch. The branch selects evidence and has no effect on task or session identity.

The equivalent CLI workflow uses JSON on standard input. Replace the example IDs and branch with the values for your installation.

```sh
printf '%s\n' '{"projectId":"example","branch":"main"}' | memories refresh-configure
printf '%s\n' '{"projectId":"example"}' | memories refresh-enqueue
printf '%s\n' '{"projectId":"example","jobId":"JOB_ID"}' | memories refresh-inspect
printf '%s\n' '{"projectId":"example"}' | memories knowledge-inspect
printf '%s\n' '{"projectId":"example","query":"card refunds"}' | memories knowledge-search
```

Copy `jobId` from the enqueue response. Poll explicitly while the job is queued or running. A complete refresh publishes a project snapshot at the pinned local commit. The default local mode reads committed Git evidence without a provider call. Source citations identify the commit, path, and blob. Git tree verification establishes the identity of that evidence. A changed path cited by a recent historical decision proposal can require review. The proposal remains historical and unverified. Interpret behavioral claims with the cited source and its stated limitations.

Inspect a section by passing its `sectionId` with the project ID to `knowledge-inspect`. A failed refresh can be retried explicitly with `refresh-retry` and the same scoped job ID. A review-required refresh retains the prior current snapshot. Page through proposed sections or replacement citations with the returned `nextOffset`, then use `knowledge-review` with `projectId`, `reviewId`, `resolution` (`accept` or `dismiss`), and a written `rationale`. Acceptance requires complete evidence and the still-current pinned ref. Dismissal records `dismissed`, clears the proposed sections and retains the resolved review record for inspection.

Start and resume use the task objective to search the project's current sections. Search is lexical and uses shared terms and stems, so narrow domain words from a file name or project vocabulary often work best. Results include freshness at the observed local ref. A moved or unavailable ref calls for checking the source before relying on the snapshot. An empty result means the query found no eligible lexical matches.

Supply `taskId` to search saved checkpoints from that exact task. Matching older checkpoints remain available alongside newer records, with caller-reported and historical freshness labels. The result limit bounds returned context. Use `task-briefing` for continuation without project search, and `task-load` for a bounded chronological packet. Checkpoint saves and compaction remain explicit.

### Provider-backed technical proposals

Use an absolute canonical worktree path when registering the project. After the developer approves the exact project, model, and categories, explicitly grant refresh consent and request provider mode:

```sh
printf '%s\n' '{"provider":"codex-cli","model":"APPROVED_MODEL","consentCategories":[],"enabled":true}' | memories executor-configure
printf '%s\n' '{"projectId":"example","provider":"codex-cli","consentCategories":["pinned-repository-source"]}' | memories refresh-provider-configure
printf '%s\n' '{"projectId":"example","mode":"provider"}' | memories refresh-enqueue
printf '%s\n' '{"projectId":"example","jobId":"JOB_ID"}' | memories refresh-inspect
```

Refresh uses the single globally configured Codex model. The global executor can be configured with an empty category list when only repository refresh is approved. Project consent authorizes only the selected repository-source categories. Changing or disabling the global model revokes incompatible project grants and drains an active refresh. Revoking one project's grant leaves other project grants intact. The existing headless executor sends bounded redacted excerpts from the pinned commit. The attempt manifest records supplied paths, blob IDs, line ranges, hashes, and omissions. Incremental provider input focuses on changed supported files. Enable `historical-decision-proposals` as the second project consent category only if the developer also approves sending brief reported decision text associated with supplied file evidence. Ordinary checkpoint text, session history, and working files stay outside the input. Best-effort redaction and bounded sampling still require choosing an appropriate repository for provider use.

For a larger repository whose whole supported inventory exceeds local bounds, provide up to 240 explicit tracked paths on the provider refresh request. The result remains partial and only describes those paths. It does not advance the whole-repository verified marker. Inspect and review the proposal against its pinned commit.

Inspect the output as `proposed-unverified`. Citation validation checks the supplied evidence identity and line bounds. A human reviewer verifies technical claims against the pinned source, then accepts with `reviewer` and `rationale` or dismisses the proposal. Accepted sections identify the reviewer and cited ranges. Search retains reviewed sections after unrelated commits and reports moved or unchecked freshness. Semantic observations flag potential conflicts for consideration and leave the historical decision intact, even when technical sections are accepted. Model sampling and cross-file dependency limits can leave relevant semantics uncovered.

Revoke with `refresh-provider-disable` and `projectId`. A revoked or uncertain attempt cannot publish. Use explicit local mode for the deterministic workflow at any time. Provider failures never switch modes automatically.

## Optional lifecycle capture

Preview `memories install all --capture` and repeat it with `--apply` to install lifecycle adapters. Review and trust the Codex hook through the harness before relying on it. Use `memories disable all --capture --apply` to remove the adapters while keeping MCP and the skills.

Manual save works with a native session ID or a local alias. Lifecycle capture requires the native session ID and an exact match with an explicitly associated task, harness, and workspace. It uses only the checkpoint fields you approve for staging. Keep confidential content out of drafts and out of checkpoints you plan to load into a provider-backed session.

Stage a draft by supplying the [checkpoint update fields](STAGE3_CONTINUITY.md#cli-example) without `dedupeKey` and with `"approved": true`. Use the same data root as the harness integration.

```sh
memories capture-stage < draft.json
```

A staged draft is pending. Use the manual save skill when you need a receipt before closing, when a lifecycle event is missed, or when the session uses an alias. Capture is local and does not enqueue extraction. Repeated delivery of the same draft returns the original checkpoint. Drafts remain in the private data root after delivery or adapter removal. To delete a draft, supply its `sessionId` and `sessionAgent` to the discard command. Discard affects future deliveries. A delivery that already read the draft may finish. If a save is unconfirmed, check the task briefing before saving manually.

```sh
memories capture-discard < session.json
```

## Reproduce the cross-agent handoff

Use a disposable worktree of Memories, an isolated data directory, and a non-sensitive task. Obtain permission for the exact foreground providers, models and data before running either harness. The trial used OpenCode `opencode/deepseek-v4.1-flash-free` and invoked Codex without a model override. The ephemeral Codex events did not identify the resolved model. Extraction consent is a separate setting.

1. Set `MEMORIES_DATA_DIR` to a new private app directory. Preview and apply `bin/memories install all --capture` with temporary `HOME`, `CODEX_HOME`, `XDG_CONFIG_HOME` and `XDG_DATA_HOME`. Check that the same invocation previews no further change. Keep the temporary configuration and CLI on the trial's search paths.
2. In Codex, use `memories-start` for a guide audit and clarify its task identity instructions. Run the focused association and checkpoint tests from `tests/storage.test.ts`. Use `memories-save` and `memories-compact`. Include one concrete remaining docs task in the checkpoint. Verify both receipts and check that the compact skill confirms its receipt in a briefing. A Codex session without MCP can use the isolated launcher directly with the same data root.
3. Start a password-protected OpenCode loopback server with the temporary XDG paths. Query its plugin list for the worktree and confirm that MCP lists `memories connected`. Start a fresh session with `opencode run --server "$OC_URL" --format json --model opencode/deepseek-v4.1-flash-free` and request `memories-resume` with only the task IDs and the current workspace/session identity. Verify that its actual MCP briefing returns the Codex continuation receipt. Ask it to verify source, perform the remaining guide edit, save, and prepare a fresh continuation.
4. For lifecycle coverage, pass the native session ID to the start/resume skill. Stage an approved, distinct draft while that session is active. Let the harness emit the event itself, then inspect a new `memories task-load` request scoped to the same task. The stored lifecycle checkpoint should be partial, unverified and attributed to that native session. Check that a different task returns no unrelated progress.
5. Remove the temporary harness configuration with `memories uninstall --apply` using the same environment. Verify the data root and receipts survive. Keep any raw logs private and publish only the trial results and reproducible commands.

## Verified coverage

| Harness | Native trigger | Captured evidence | Coverage limits |
| --- | --- | --- | --- |
| Codex CLI 0.172.0 | `Stop` after a completed turn | An isolated native run with a local SSE fixture staged a draft against the real `thread.started` ID. A fresh CLI briefing found one partial checkpoint after the turn. | The model fixture issued no remote call. Hook trust is required. Headless output did not surface the hook's receipt, so inspect the briefing. `SessionEnd` had a 3-second runtime cap and did not confirm a cold-core save. |
| OpenCode 2.3.0 | `session.execution.succeeded` while the server remains running | A live successful turn in the trial emitted the event without a workspace. A scoped session lookup found the workspace, and a fresh CLI load confirmed the staged draft was delivered. | Standalone exit can race an asynchronous delivery. Use the manual save if the server exits or the receipt is absent. |
| Both | Explicit save and portable compact | The real handoff saved two Codex and two OpenCode receipts, including one compact continuation from each harness. | Native compaction completion, interruptions, crashes and full transcript coverage were outside the verified adapter paths. Save manually before discarding context. |

The trial used Linux x86-64 and Node.js 24.21.0. Codex loaded the installed skill assets and used the installed CLI fallback when its project-local MCP config was skipped in the untrusted checkout. It clarified task identity and switching, passed the two focused storage assertions, and saved a continuation whose next step was a troubleshooting table. OpenCode's new session loaded the resume skill and received that continuation over MCP. It verified the CLI behavior from source, added the table, passed the same focused assertions, and confirmed both its explicit save and compact receipts in a scoped briefing. That briefing reported no truncation or omitted checkpoints. OpenCode also read the briefing through the installed CLI.

The first OpenCode turn staged a draft, but the initial plugin needed a workspace lookup for that event version. A follow-up successful native turn on the same server-session data, with that lookup enabled, delivered the draft. A fresh load found five checkpoints in total across the two agent sessions. All five were partial and unverified. The trial used only guide and test material. It did not measure productivity against a control. No extraction was enqueued, and the isolated configuration left the user's existing agent setup untouched.

Run the settings and capture checks without a model:

```sh
node --experimental-strip-types --test-concurrency=1 --test tests/capture.test.ts tests/installer.test.ts
node --experimental-strip-types --test --test-isolation=none \
  --test-name-pattern='session association is explicit|association-aware checkpoint updates' tests/storage.test.ts
npm run check
npm run build
npm run db:check
npm test
git diff --check
```
