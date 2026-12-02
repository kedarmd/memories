# Memories

A local-first, agent-agnostic memory system for coding sessions and software projects.

Memories keeps task checkpoints in a private local database. Start a task in Codex or OpenCode, save progress with source references, and load a scoped briefing in a fresh session.

See the [Linux daily workflow](docs/DAILY_WORKFLOW.md) for setup, commands, and harness coverage.

## What lives here

- [`docs/PRD.md`](docs/PRD.md): approved direction and V1 workflows
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): boundaries and proposed technical design
- [`docs/ENGINEERING_PRINCIPLES.md`](docs/ENGINEERING_PRINCIPLES.md): engineering guardrails
- [`docs/SPIKE_PLAN.md`](docs/SPIKE_PLAN.md): experiments and pass/fail criteria
- [`AGENTS.md`](AGENTS.md): instructions for coding agents working in this repository

## Development

Requires Node.js 22 or newer.

```sh
npm install
npm run check
npm test
npm run build
```

## Constraints

- Core storage and retrieval must not depend on a specific coding harness.
- Work within the approved milestone scope.
- Keep source provenance, data integrity, and user control explicit.
