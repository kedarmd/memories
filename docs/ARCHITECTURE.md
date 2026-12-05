# Memories — V1 Technical Architecture

**Status:** Conditional V1 architecture recommendation awaiting the owner's decision in [FEASIBILITY_DECISION.md](FEASIBILITY_DECISION.md). This is not implementation authorization.
**Guiding rule:** Agent-agnostic core; harness integration at the edges.

## 1. Shape of the application

Memories is a **globally installed local application**, not a per-project npm dependency or hosted SaaS. It exposes a CLI, an MCP-facing integration surface, a local browser UI, and a single shared core. Its backend serves built React/Vite static assets and local APIs from the same application process.

```text
coding harness A ─ stdio/adapter ┐
coding harness B ─ stdio/adapter ├── local shared core ── SQLite (+ FTS5)
CLI ──────────────────────────────┤         │
Browser UI ─ local HTTP/API ──────┘         └── durable job queue ── 1 headless executor
```

V1 chooses **one user-level application data root, one logical knowledge database, one coordinated on-demand core, and at most one AI-intensive headless job per installation**. Multiple lightweight MCP adapters/processes are acceptable. F5 verified one core per configured data root only; it did not verify this user-wide, multi-project topology. Before expanding runtime scope, prove two independent real MCP clients and a CLI client share this core and database while project/task isolation holds. Coordination metadata may be stored separately; it is not a second knowledge database. Connectivity, session discovery, lifecycle capture, and skill installation must not leak harness-specific assumptions into the core.

Stage 2's Linux-only shared-core and real-MCP evidence, including the pinned SDK release, operation contract, lifecycle, limits, security model, and known gaps, is recorded in [STAGE2_RUNTIME.md](STAGE2_RUNTIME.md). It demonstrates the protocol/storage foundation but does not claim Stage 3's cross-agent task-association workflow or broader platform support.

## 2. Technology choices

- Node.js LTS and strict TypeScript.
- SQLite as the **only database**; Drizzle for relational schema and migrations; FTS5 for lexical search.
- Zod for validation at trust boundaries including AI-produced structured output.
- Effect for orchestration, explicit errors, service lifetimes, cancellation, bounded retries, and worker concurrency. Do not duplicate Zod schemas with Effect Schema without a specific need.
- MCP for standardized coding-agent operations, alongside a local HTTP API for the UI and CLI-facing application services.
- React SPA + Vite + Tailwind CSS + shadcn/ui + Lucide. The backend serves the production UI. No SSR. Keep routing and API cache libraries optional until justified.
- A separately configurable **global default headless coding executor** for application-initiated model work. No per-project override in V1.

Effect makes workflow behavior explicit and testable; it does **not** make LLM reasoning deterministic.

## 3. Modules and boundaries

Suggested logical modules (modular monolith; not microservices):

| Module | Owns | Must not own |
|---|---|---|
| Project/workspace registry | Stable IDs, repo roots, worktrees, primary branch, active/archive state and identity-checked settings | Harness-specific parsing |
| Task/session registry | Stable task/session IDs and associations | External issue authentication |
| Knowledge store | Current docs, task memories, checkpoints, provenance, freshness | LLM prompt construction |
| Retrieval | Scoped SQL/FTS5, deduplication, evidence packaging | Agent-specific tool syntax |
| Job coordinator | Durable jobs, single-worker arbitration, cancellation/retry | Git mutation |
| Extraction/reconciliation | Structured proposals, evidence linkage, doc maintenance | Direct unvalidated DB writes |
| Git evidence | Read-only diffs, ancestry/commit/source checking | Project memory authority by itself |
| MCP/agent adapters | Harness integration, capability detection, event normalization | Core storage logic |
| UI/API | Read-only explorer, search, job/review status | Duplicate business rules |
| CLI/setup | Global config, project registration, explicit integration installation | Automatic modification of repo files during init |

Start with simple interfaces and cohesive modules; don't implement a generic plugin runtime before needed.

## 4. Identifiers and scope

- **Project:** stable Memories-issued ID. Git remotes and paths are hints; worktrees and directory renames must not silently split or merge projects.
- **Workspace:** a checkout/worktree and its current Git state. Store path, branch name (display hint), relevant commit SHA, and dirty-state signals where available.
- **Session:** a harness session, mapped to a stable internal ID and recorded with source-agent metadata. The session may exist without a task.
- **Task:** stable Memories ID, optional external issue provider/key/URL and objective. A session has at most one *active task association* at a time, but may have task history across checkpoints.

For an explicit task-create operation, an agent with authorized issue access may fetch and normalize task details; the core accepts provider-independent data. Branch matching is a hint. Ask on ambiguous matches. No automatic context injection on session startup.

Project documents on the primary branch represent current verified shared knowledge. Branch-specific observations remain traceable to their workspace/commit. The UI can show all branches with tags; routine agent retrieval stays task-centric and current-workspace aware.

## 5. Storage model (conceptual, not final DDL)

All durable knowledge records live in **one SQLite database** in the installation's user-level application data directory. Every request, job, and query carries explicit project scope and task scope where applicable. F5's separate owner-lock database is spike evidence, not a second knowledge database requirement. Candidate tables:

- `projects`, `workspaces`, `repository_aliases`
- `sessions`, `tasks`, `session_task_associations`
- `session_events` (only events available and approved for capture), `checkpoints`
- `memories` (current memory identity/content/scope/status), `memory_sources`, `memory_relations`
- `project_documents`, `document_sections`, `section_sources`
- `jobs`, `job_attempts`, `pending_reviews`
- FTS5 virtual tables/indexes over appropriate memory/document-section text.

**Project documents:** current-state, structured Markdown content (potentially assembled from individually identified sections); updated in place with transactional replacement; no historical document-version archive in V1. Keep verified commit and freshness metadata.

**Task memories:** focused records plus durable checkpoints. Keep historical decisions and supersession chains. Large raw transcripts are not automatically permanent knowledge; capture/retention policy must be validated and disclosed. Do not assume every harness can export the full transcript.

**Sources/citations:** first-class references to file/repository/commit and line/section when verifiable, session event/checkpoint, or external issue/document. Support many-to-many references; never fabricate missing citations. Preserve source confidence/freshness separately from the user's review status.

Use SQLite WAL, foreign keys, indexed scopes, short transactions, and a busy timeout. Heavy inference and repository scanning occur outside DB transactions. Persist job/checkpoint state before acknowledging it.

## 6. Retrieval design

1. Resolve an explicit project and (when appropriate) task/workspace; never use the last visited project as a default for server-side job scope.
2. Select eligible active memories/current documents with relational constraints. Historical retrieval is opt-in. Warn about applicable potentially stale records.
3. Retrieve candidates via SQLite FTS5 and direct task/document relationships.
4. Deterministically rank eligible results by relevance, scoped associations, authority/evidence, and freshness; deduplicate.
5. Return a compact context packet with source references and sufficient context, rather than every matching memory. Allow progressively refined lookup.

**No mandatory embeddings in V1.** Build a search-provider boundary so semantic/vector candidates can be introduced if benchmark results justify them. Do not automatically spawn an AI ranking agent on every retrieval.

The UI's simple search is deterministic and no-LLM. Temporary memory-only chat retrieves scoped records first and can call the configured global executor only after a separate per-question opt-in. The prompt contains only bounded retrieved records and the question; the temporary workspace has no repository files. Chat history and answers are not persisted.

## 7. Capture, skills, and execution contract

| Skill | Frontend behavior | Background behavior |
|---|---|---|
| `/memories-task-create` | Resolve/import objective; create/reuse task; link session; return relevant project context | None required for deterministic path |
| `/memories-load` | Retrieve/filter/deliver task and project context | None required for deterministic path |
| `/memories-update` | Persist a checkpoint and report durable receipt | Queue extraction/reconciliation via shared worker |
| `/memories-compact` | Ensure a durable and usable continuation checkpoint/briefing before success | May use isolated extraction to generate it; native in-place compaction is optional |
| `/memories-refresh` | Explicitly request refresh and report queued/running/completed accurately | Headless read-only Git-aware repository scan and document reconciliation |

**Automatic capture:** Attempt checkpoints using existing agent instructions and native lifecycle events where supported. Per-adapter coverage is a measured capability, not a universal guarantee. A foreground coding agent may supply structured current-session checkpoints if its raw conversation cannot be accessed.

**Single-worker policy:** normal HTTP/MCP retrieval and checkpoint writes remain concurrent. AI-intensive extraction and refresh jobs share one durable, serialized queue. Never launch duplicate workers from multiple MCP adapters or re-capture the memory executor's own sessions.

**Status truth:** Distinguish `saved`, `queued`, `proposed-unverified`, `verified`, `superseded`, `failed`, and `review-required`. A saved checkpoint is not extracted; a queued job is not a completed update; schema-valid model output is not verified knowledge. Unsupported citations block automatic promotion. Record verifier/reviewer and evidence. Keep freshness separate from verification and lifecycle. Compact only reports success when a continuation artifact is usable.

## 8. Knowledge reconciliation and Git

- The configured primary branch is the default source for current project-wide implementation knowledge.
- A merge/squash/fast-forward into that branch establishes integration evidence, **not** universal truth about the semantics of the change.
- Automatic supersession is allowed when evidence establishes a clear replacement, with traceable sources. Uncertain, conflicting, or partial changes become UI review items.
- Project documentation reflects current verified state, updated transactionally; historical reasoning stays in task/decision memories.
- Distinguish active/superseded/invalidated lifecycle from verified/potentially-stale/unverified freshness and confidence.
- `memories-refresh` is explicit. No always-on Git watchers or surprise repository scans. If the currently active development session changes code, normal checkpoint extraction can capture that without requesting a separate refresh.
- Refresh analysis must be read-only with respect to the repository. Never advance the success checkpoint after a failed or incomplete refresh.
- When an old memory appears stale, return a warning. The coding agent may suggest explicit refresh, but does not autonomously trigger it.

### 8.1 Source-linked project documentation

- Keep deterministic path inventory and lexical observations in a separate source-evidence store. They support change detection, citation lookup and retrieval, but never appear as accepted project documents. Search labels them as source observations.
- Derive bounded provider batches from repository path and shared project-context metadata. Discovery does not parse language syntax or imports. Group IDs are internal; the provider chooses semantic titles and parent links, and the published hierarchy does not reproduce directory names.
- Keep provider prompts bounded by both path count and bytes. Persist exactly which pinned sources were supplied and which were omitted. A completed local path inventory does not imply complete provider input or complete documentation.
- Reconcile documents by stable semantic key and source citations. Update matching accepted documents in place only after explicit human review. Preserve unrelated documents; keep changed citations stale until reviewed; never auto-delete or auto-accept. If the accepted review base changes while a proposal is pending, require a fresh proposal.
- Report inventory, provider input, documentation and verification coverage as separate facets. A repository can have complete path inventory and partial documentation coverage.
- Keep review proposals bounded and summary-first. Human reviewers can inspect topic hierarchy, source ranges and uncertainty before accepting or dismissing the batch.

## 9. Runtime and packaging

- One user-level `memories` installation provides CLI and built frontend assets and owns the shared V1 data root/database.
- `memories init` registers a repo only; other explicit commands install skills or integration instructions, preserve existing files, and avoid duplicates.
- A local UI command can start/connect to the core without any coding agent running.
- On-demand startup must coordinate simultaneous callers, reuse the existing core across projects, handle stale ownership/crashes, and stay alive while clients or pending jobs require it. Shut down when idle with no outstanding work. The first implementation gate exercises two real MCP clients plus CLI, multi-project isolation, protocol lifecycle/errors, and restart recovery. F5 JSON IPC is not MCP evidence. Exact production IPC/HTTP and ownership strategy remains subject to that gate.
- The core and database stay usable if the default headless agent is unavailable; AI-dependent jobs show actionable errors, without silently switching providers.
- Respect project isolation on every request and every background job. Limit local network exposure; authenticate/authorize local API access as justified by the host threat model. Never assume localhost alone solves all security concerns.
- Project archive and settings changes cross the shared-core invocation gate. Archive is non-destructive, rejects queued/running extraction or refresh work and concurrent core requests, invalidates active session associations, and advances the project lifecycle version. Root changes require the same verifiable Git common directory, reject active jobs and concurrent core requests, invalidate session associations, revoke project repository-source consent, and advance that version. Capture drafts carry the lifecycle version observed during briefing and cannot be delivered after archive, restore, or a root change. Session-attributed checkpoint writes after a lifecycle transition require the version from a fresh task briefing; version-zero projects retain the existing input contract. Restoring rechecks canonical Git identity; legacy root hints remain explicitly unverified until the owner confirms the current repository. Restore does not resume work or recreate consent. Archived reads remain available; project-scoped writes and inference remain gated until restore.
- The browser explorer binds only to IPv4 loopback and exposes bounded project/task/document/search routes plus narrowly scoped POST routes for review resolution and temporary chat. A reusable-per-process random bearer token is delivered in the URL fragment, moved into browser session storage, and removed from the address bar; the API checks the token, Host, and any supplied Origin/Fetch Metadata. It does not enable CORS. Review writes reuse the existing pinned-ref, single-resolution transaction. Chat calls no model unless the user opts in for that request; it never reads Git or repository files and does not persist the conversation. Starting the app can resume previously authorized queued work through the normal worker lifecycle.

## 10. Explicitly deferred

Separate vector database; embedding service/model distribution; graph DB; interactive graph/Mermaid UI; SSR/full-stack React framework; remote team server; background Git watcher; generic plugin marketplace; persistent developer-chat history; per-project headless executor selection; fully automatic cross-harness session capture guarantee.

## 11. Conditional acceptance gates and remaining uncertainties

The proposed V1 sequence is staged: (1) minimal migration-backed persistence, stable project/task identifiers, and a scoped CLI contract; (2) real MCP protocol and shared-core validation against that persistence foundation; (3) explicit task association, durable attributed checkpoints, and source-linked cross-agent loading. Each stage requires its own owner-approved issue after the preceding stage is merged and accepted. F6 remains a recommendation pending owner decision. Do not include automatic capture, AI extraction, UI, refresh, or embeddings in these initial stages.

Before enabling real extraction, validate read-only enforcement, timeout/process cleanup, recursion prevention, at-least-once side-effect recovery, redaction/retention, and provider disclosure/consent. Keep Linux as the only evidenced platform until other platform suites pass. Maintain conservative empty/weak FTS5 results; use a larger labeled corpus with zero-overlap paraphrases and broad-query precision before considering semantic infrastructure. See [FEASIBILITY_DECISION.md](FEASIBILITY_DECISION.md) for gates, risks, and no-go triggers.

## 12. Remaining design uncertainties

Lifecycle events and content access in supported harnesses; headless executor command and non-interactive permissions; secure session redaction and retention; code citation verification across commits; cross-platform single-instance service coordination; performance and quality of FTS5 retrieval; mixed branch/worktree correctness.
