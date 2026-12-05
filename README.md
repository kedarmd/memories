# Memories

A local-first, agent-agnostic memory system for coding sessions and software projects.

Memories keeps task checkpoints in a private local database. Start a task in Codex or OpenCode, save progress with source references, and load a scoped briefing in a fresh session.

See the [Linux daily workflow](docs/DAILY_WORKFLOW.md) for setup, commands, and harness coverage.

## Quick start

Follow these steps to save a task in one coding session and continue it in another. The everyday workflow does not require a background AI executor.

### 1. Install Memories

Requires Linux x64, Git, Node.js 22.6.0 or newer, npm, and Codex or OpenCode for the coding-agent workflow. From a checkout of this repository:

```sh
npm ci
npm pack
npm install --global ./memories-0.3.0.tgz
memories --help
```

This installs a locally built package, not a published npm release. If you already installed Memories from a checkout, follow the [upgrade instructions](docs/DAILY_WORKFLOW.md#upgrade-from-a-checkout-installation) first. Preserve your existing data directory and enable lifecycle capture again only if you want it.

### 2. Connect your coding agents

```sh
memories install all
memories install all --apply
```

The first command previews the changes; review them before applying. Replace `all` with `codex` or `opencode` to install just one integration. This installs the MCP configuration and Memories skills. Restart the configured agents. Both use the same private database (default: `~/.local/share/memories`).

### Register and manage projects

Run `memories register-project` from a repository in a terminal to resolve nested paths to the canonical Git root, edit the suggested ID and display name, and confirm before saving. JSON automation remains supported with `memories register-project --input project.json` or piped JSON. The browser's **Add project** action performs the same local Git-root check and can optionally queue a local-only first refresh.

```sh
printf '%s\n' '{"id":"memories","name":"Memories","gitRoot":"/absolute/path/to/memories"}' | memories register-project
```

List and manage existing projects with `memories projects`, `memories projects --archived`, `memories project-update --input settings.json`, `memories project-archive --input scope.json --confirm`, and `memories project-restore --input scope.json`. For legacy archived repositories without recorded identity evidence, inspect `memories project-restore-preview --input scope.json` and pass its current `identity` as `expectedIdentity` to the restore input; the output labels the historic identity as unverified. Archiving retains project data and invalidates active session associations. Settings changes cannot rebind a project to a different Git identity; changing the root clears session associations and repository-source consent after queued work has drained.

### 3. Start a task

Open Codex or OpenCode in the project you want to work on and enter this prompt **in the agent**, not your terminal:

> Use memories-start for project example-app. My task is to add a settings page. Register the current repository if needed.

The agent registers or selects the project and task, associates the current session, and searches relevant saved knowledge. Keep the returned project and task IDs. In Codex you can also invoke the skill as `$memories-start`.

### 4. Build project knowledge (optional)

In the coding agent, ask:

> Use memories-refresh for example-app, with main as the primary branch. Refresh in local mode and inspect the result.

Use your actual registered project ID and local primary branch. The default refresh reads committed Git evidence without a model call. It does not include uncommitted changes or fetch remote branches. Ask the agent to inspect progress until it reports a completed, failed or review-required result; review-required refreshes need your explicit decision. Repeat after meaningful commits or merges when you want updated project knowledge.

### 5. Work and save progress

Continue coding as usual. At a meaningful checkpoint, ask the agent:

> Use memories-save to record the progress, decisions, checks, blockers and next action for this task.

Check that Memories returns a committed `saved` receipt. Saving does not automatically extract knowledge using AI or capture the full conversation.

Before leaving the task or moving to a fresh session, ask:

> Use memories-compact to prepare a handoff for a fresh session.

This saves a continuation checkpoint and confirms it in a task briefing. Keep the current session open until the handoff is confirmed. Native context compaction is a separate harness action.

### 6. Resume in another session or agent

Start a fresh Codex or OpenCode session in the project checkout. Replace the example task ID with the exact ID from the handoff:

> Use memories-resume for example-app / TASK_ID and continue the next action.

The agent loads the bounded task briefing and relevant project knowledge. It should report missing evidence, omissions or unverified references and check source before relying on uncertain claims. Save new progress with `memories-save`. To switch tasks within one session, save first and explicitly invoke `memories-start` for the destination task.

### 7. Explore your memories in the browser

In a terminal:

```sh
memories ui
```

Open the printed private local URL and keep the terminal running. Do not share its access token. Select the registered project, then use:

- **Overview / Knowledge:** browse saved project documentation and citations.
- **Tasks & checkpoints:** inspect saved task progress and provenance.
- **Search:** find relevant saved documentation or include a selected task's history.
- **Refresh activity:** inspect refresh outcomes and resolve eligible review items after checking the evidence; enter your name and rationale.
- **Memory chat:** ask a question about stored memories, optionally including one task. Without inference, this returns matching saved records rather than a generated answer.

Press Ctrl+C in the terminal to stop the browser server. Browser search and local-only chat do not call a model or inspect repository files.

### 8. Optional AI and lifecycle capture

For synthesized memory-chat answers, explicitly configure the global Codex CLI executor with a model you approve. Replace `APPROVED_MODEL` with an available model identifier:

```sh
printf '%s\n' '{"provider":"codex-cli","model":"APPROVED_MODEL","consentCategories":[],"enabled":true}' | memories executor-configure
```

In Memory chat, select the one-question inference checkbox before submitting. Retrieved memory snippets and the question may be sent outside your machine; do not include confidential data unless you approve that provider exposure. The conversation is not persisted by Memories. Repository-source proposals and checkpoint extraction require separate explicit consent; see the [provider refresh guide](docs/DAILY_WORKFLOW.md#provider-backed-technical-proposals) and [extraction guide](docs/STAGE4_EXTRACTION.md#consent-and-configuration).

Manual save and resume work without lifecycle capture. If desired, preview `memories install all --capture` and apply it with `--apply`. Capture delivers explicitly approved staged drafts on supported harness events, not automatic full transcripts. See [optional lifecycle capture](docs/DAILY_WORKFLOW.md#optional-lifecycle-capture).

For troubleshooting, disable/uninstall, and detailed CLI examples, see the [Linux daily workflow](docs/DAILY_WORKFLOW.md).

## What lives here

- [`docs/PRD.md`](docs/PRD.md): approved direction and V1 workflows
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): boundaries and proposed technical design
- [`docs/ENGINEERING_PRINCIPLES.md`](docs/ENGINEERING_PRINCIPLES.md): engineering guardrails
- [`docs/SPIKE_PLAN.md`](docs/SPIKE_PLAN.md): experiments and pass/fail criteria
- [`AGENTS.md`](AGENTS.md): instructions for coding agents working in this repository

## Development

Requires Node.js 22.6.0 or newer.

```sh
npm install
npm run check
npm test
npm run build
```

## Local browser explorer (development checkout)

For development from source, build the local web assets, then start the browser explorer:

```sh
npm run build
npm run memories -- ui
```

The CLI prints a fresh local URL with a per-process bearer token. The token is reusable while that server process is running; the browser moves it from the URL fragment into session storage. Keep the terminal open while browsing; press Ctrl+C to stop. The explorer binds to `127.0.0.1`; read/search routes are bounded and review/chat actions require scoped requests. Chat searches stored memories without inference unless you opt in for that question to send retrieved snippets to the configured executor. It never reads repository files and does not retain chat history. Starting Memories can still resume work that was already authorized and queued through the normal worker lifecycle. Search uses local FTS5 and returns citations and freshness labels with each result.

## Constraints

- Core storage and retrieval must not depend on a specific coding harness.
- Work within the approved milestone scope.
- Keep source provenance, data integrity, and user control explicit.
