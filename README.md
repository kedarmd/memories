# Memories

A local-first, agent-agnostic memory system for coding sessions and software projects.

Memories keeps task checkpoints in a private local database. Start a task in Codex or OpenCode, save progress with source references, and load a scoped briefing in a fresh session.

See the [Linux daily workflow](docs/DAILY_WORKFLOW.md) for setup, commands, and harness coverage.

## Install the Linux package

The package currently targets Linux x64 and requires Node.js 22.6.0 or newer. From a checkout, create a distributable package and install it globally:

```sh
npm pack
npm install --global ./memories-0.3.0.tgz
memories --help
```

`npm pack` builds the browser assets before producing the archive. The installed `memories` command includes the CLI, MCP adapter, harness skills, migrations, and browser UI. This workflow validates a local package archive; it does not publish a release to npm.

When moving from a checkout installation, run that installer's `uninstall --apply` before installing the package, then reinstall harness integrations with the same `--data-dir`. The sequence preserves the existing database and avoids stale absolute launcher or capture-hook paths; see the [upgrade steps](docs/DAILY_WORKFLOW.md#upgrade-from-a-checkout-installation).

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

## Local browser explorer

Build the local web assets, then start the browser explorer:

```sh
npm run build
npm run memories -- ui
```

The CLI prints a fresh local URL with a per-process bearer token. The token is reusable while that server process is running; the browser moves it from the URL fragment into session storage. Keep the terminal open while browsing; press Ctrl+C to stop. The explorer binds to `127.0.0.1`; read/search routes are bounded and review/chat actions require scoped requests. Chat searches stored memories without inference unless you opt in for that question to send retrieved snippets to the configured executor. It never reads repository files and does not retain chat history. Starting Memories can still resume work that was already authorized and queued through the normal worker lifecycle. Search uses local FTS5 and returns citations and freshness labels with each result.

## Constraints

- Core storage and retrieval must not depend on a specific coding harness.
- Work within the approved milestone scope.
- Keep source provenance, data integrity, and user control explicit.
