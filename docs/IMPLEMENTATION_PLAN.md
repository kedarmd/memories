# Memories — Milestone Delivery Plan

**Status:** Revised delivery strategy after M2.1; future batches require explicit owner approval.  
**Source of product requirements:** [PRD](PRD.md)  
**Source of proposed design:** [Architecture](ARCHITECTURE.md)  
**Feasibility protocol:** [Spike Plan](SPIKE_PLAN.md)  
**Working agreement:** [Engineering Principles](ENGINEERING_PRINCIPLES.md) and [AGENTS.md](../AGENTS.md)

## 1. Intent and sources of truth

Deliver usable developer workflows in bounded, reviewable batches. This roadmap defines **order, dependencies, and decision gates**; the PRD defines required outcomes; the architecture describes the current proposed approach; GitHub Issues record **approved batch outcomes and work packages**; PRs hold implementation and verification evidence.

Do not duplicate an issue's evolving progress in this roadmap. Record progress in GitHub Issues/PRs. Update this document only when sequencing, scope, or a decision gate changes. Future work below is **provisional**, not permission to implement it.

A batch is a coherent user-facing outcome with defined acceptance criteria. Group related changes and their tests/documentation; delegate independent work packages without imposing an owner approval gate on each. Split independently risky outcomes or diffs that cannot be reviewed together.

## 2. Milestone execution contract

The strict serial approach established the feasibility and M1/M2.1 foundations. With those accepted, use milestone-level approval and dependency-aware parallel execution to reduce manual handoffs. Do not weaken engineering or safety gates.

1. **Plan and approve:** Record one bounded delivery batch in GitHub with linked requirements, scope, exclusions, dependencies, measurable acceptance criteria, risk classification, and validation evidence. The owner approves the batch once. An existing issue or roadmap entry is not authorization. Codex may create constituent issues and refine in-scope work packages without further approval.
2. **Orchestrate:** Codex acts as lead orchestrator, verifies repository/issue/PR state, maps dependencies and file ownership, and delegates independent packages to available subagents in isolated worktrees/branches. Keep shared contracts, migrations and overlapping edits ordered. A single agent may execute packages serially when delegation is unavailable; no extra owner approval is required for these internal steps.
3. **Integrate:** The lead integrates compatible packages on the batch branch, checks cross-package contracts and runs combined validation. Unmerged dependencies may be tested together on the integration branch, but must not be treated as accepted or released. Use separate coordinated PRs only when independent risk or diff size justifies them, and merge in dependency order by owner decision.
4. **Review internally:** Before external review, use an independent reviewer in fresh context when available to examine requirements, implementation, tests, safety and acceptance evidence. The lead fixes actionable findings, reruns affected checks, and repeats the review as needed without owner intervention. Disclose when independent review was unavailable; self-review is not independent review.
5. **Present:** Prefer one integrated PR for the batch. Include an evidence matrix against acceptance criteria, risk classification, commands/results, limitations, and unresolved findings. A failed or untested gate cannot be called passed. External review focuses on residual risk and acceptance; agents may address subsequent in-scope feedback autonomously.
6. **Accept and merge:** The owner retains final merge and issue acceptance authority. No autonomous merge, self-approval, or premature issue closure. Do not start a different batch until the owner accepts the current one, unless explicitly authorized.
7. **Escalate only material decisions:** Stop for blockers that cannot be resolved within scope, incompatible architecture/prerequisites, changed privacy or security boundaries, new provider consent, potentially destructive data/configuration changes, or scope expansion. Propose a decision with evidence; do not silently redefine requirements.

Parallelism applies within the approved batch, not to unrelated future features. GitHub provides an audit trail rather than a concurrency lock; `AGENTS.md` is advisory, not an access-control mechanism. Use worktree isolation, permissions and branch protection as appropriate.

### Risk-based verification and review

| Risk | Examples | Required approach |
| --- | --- | --- |
| High | Persistence/migrations, scope isolation, subprocess recovery, security, privacy/consent, installer or configuration mutations | Rigorous independent review, focused negative/failure/recovery tests, and applicable integration/upgrade evidence; unresolved safety findings block merge. |
| Medium | Harness integrations, retrieval, business logic | Targeted unit/integration tests, real harness evidence where capability is claimed, internal review and final acceptance. |
| Low | Documentation, presentation, non-mutating CLI ergonomics | Proportionate consistency, rendering or smoke checks and lightweight review. |

Classify by behavior and blast radius, not file type; a seemingly simple installer or UI can be high risk if it changes data/configuration or exposes sensitive information. Run the applicable repository gates on the integrated implementation; do not omit required safety checks to meet a speed target. Reuse valid evidence for unchanged components and avoid unnecessary live provider calls. Explicitly distinguish deterministic tests, real harness verification, and owner-authorized inference.

## 3. Issue/PR sizing and completion

**Good size:** one demonstrable developer workflow or cohesive delivery batch with independently testable work packages and a reviewable integrated result.

**Too small:** only create one interface/table/function without an independent review result.

**Too large:** capture + extraction + retrieval + UI in a single PR; or a diff whose evidence cannot be reviewed together.

Each batch issue must specify an outcome, scope, non-goals, prerequisites, acceptance criteria, reproducible validation, and deliverables. Work packages may be tracked in the batch issue or linked issues; distinguish accepted prerequisites from dependencies integrated within the batch. A spike additionally specifies its hypothesis and pass/fail/inconclusive decision. Do not declare a spike passed from documentation review alone; a negative result is acceptable if its evidence and fallback are explicit.

A PR is complete only when acceptance evidence is reviewable, failures are reported, and any required documents are updated. Do **not** infer success merely from code compiling or the existence of a GitHub merge. Use `Refs #N` rather than an automatic issue-closing keyword until the owner confirms the acceptance check.

## 4. Milestone F — Feasibility experiments (historical)

These five completed feasibility tasks followed [SPIKE_PLAN.md](SPIKE_PLAN.md) in dependency order. Retain their original gates as historical rationale; do not reopen them or repeat experiments without a concrete new need.

| Order | Candidate issue | Depends on | Reviewable output and acceptance gate |
| --- | --- | --- | --- |
| F1 | **Session capture capabilities — Codex and OpenCode** | Foundation PR merged | Reproducible event/session-access probes in each harness; versions and environment captured; sanitized event evidence; lifecycle/compaction/crash coverage matrix; distinguish confirmed vs unsupported access; no claim of universal transcript capture. |
| F2 | **Isolated headless memory extraction** | F1 findings accepted | Bounded input and normalized checkpoint contract, independent subprocess experiment, Zod-validated proposals with provenance/uncertainty, repeat/failure cases, repo remains unchanged, no recursive capture; explicit fallback for missing source data. |
| F3 | **Cross-agent task continuation** | F1 + F2 accepted | Minimal persistent checkpoint/task association and explicit retrieval integration; reproducible work-in-Codex → continue-in-OpenCode demonstration without copying original chat; measure omissions and irrelevant context. Reusing a tiny SQLite fixture is allowed; no production-grade service. |
| F4 | **Scoped lexical retrieval benchmark** | F3 minimal memory records | SQLite/FTS5 fixture with active, unrelated, superseded, and paraphrased cases; labeled expected hits, reproducible ranking/precision/recall checks, citation and task-isolation tests; documented gaps and vector-search decision, not embeddings implementation. |
| F5 | **Single on-demand core and worker coordination** | F2 + F3 contract, F4 if needed | Two simultaneous MCP/CLI callers reuse one core, at most one AI-intensive worker, reads remain responsive, durable checkpoints survive crashes, stale-startup recovery and idle exit demonstrated; report OS-specific uncertainties. |

**F1 scope explicitly excludes:** full transcript ingestion, production database schema, full plugin framework, service lifecycle, UI, and the memory extraction engine.

**F2 scope explicitly excludes:** broad document generation, complete task lifecycle and full project refresh. Keep the extractor read-only with verifiable filesystem checks, not prompts alone.

**F3 scope explicitly excludes:** automatic task inference, complete agent onboarding, UI and polished memory search.

**F4 scope explicitly excludes:** embedding indexes, vector infrastructure, AI relevance adjudication per query.

**F5 scope explicitly excludes:** full production packaging and broad cross-platform certification.

**Feasibility gate (F6, review decision; not necessarily a code issue):** Consolidate the recommendation in `docs/FEASIBILITY_DECISION.md`; preserve `docs/SPIKE_RESULTS.md` as the historical experiment record; record verified capabilities, failed assumptions, security/privacy conditions, and resulting changes to `docs/ARCHITECTURE.md`. Owner approves go/no-go or revised scope before V1 implementation. Do not label this gate complete simply because F1–F5 PRs merged.

**F6 recommendation:** See [FEASIBILITY_DECISION.md](FEASIBILITY_DECISION.md). The proposed outcome is CONDITIONAL GO only for a narrow explicit continuity slice, subject to owner decision and separate issue approval. V1 topology is one user-level data root/database/core; F5 did not validate that topology. Real MCP interoperability and multi-project isolation are first-slice gates.

## 5. V1 delivery roadmap

The ordering is a working hypothesis, **not a frozen implementation specification**. Refine it using accepted feasibility and personal-use evidence and the [PRD acceptance criteria](PRD.md#7-v1-acceptance-criteria). Only the owner-approved batch is active; later batches are provisional. Prefer usable workflows over isolated technical components.

### M1 — Core continuity (completed)

M1 was delivered in three sequential stages, accepted through issues #15, #17 and #19. Preserve these outcomes and their regression coverage.

1. **Persistence foundation and scoped CLI contract.** Add only the minimal Drizzle-owned SQLite schema and migrations for stable project/task identity and durable checkpoint records, plus the scoped CLI operations needed to exercise those records. Acceptance: fresh install and migration upgrade/reopen preserve IDs and checkpoint attribution; uniqueness/foreign-key constraints and negative scope tests pass; CLI operations cannot read or write another project/task's records. This is the prerequisite for every workflow that claims durability.
2. **Real MCP and shared-core protocol proof.** On the accepted storage foundation, add the actual MCP server/client contract and verify two independent MCP clients plus CLI reuse one user-level core. Acceptance: real protocol discovery and requests, protocol errors/cancellation/lifecycle, and restart/reconnection behavior are exercised against that core. Keep this stage limited to proving transport and shared-core behavior; task/checkpoint workflow acceptance belongs to Stage 3. This places MCP validation immediately after the persistence foundation, not in late packaging/UI work.
3. **Explicit cross-agent continuity.** Use the Stage 1 records and Stage 2 MCP contract for explicit task create/association, durable attributed checkpoint update, and source-linked load. Acceptance: a non-sensitive task can be checkpointed through one client and loaded through another; `saved` is reported only after commit; source status and task/project scope are explicit; multi-project/task negative tests show no leakage. No AI extraction or automatic capture is required.

The M1 personal-use trial (#21) is complete. M2.1 (#22, PR #23) is also accepted; these foundations remain the prerequisites for the revised delivery batches.

### M2.1 — Durable extraction queue (completed)

Durable single-worker queue and configurable headless executor with recovery, explicit consent, and accurate job/proposal status. Accepted in #22 / PR #23; retain its scope, process recovery and sandbox gates.

### Batch A — M2.2 Daily Developer Workflow (next; proposed)

Combine M2.2 (verified capture and compact/continuation skills) with the minimal installation and onboarding portion of M3.1. The outcome is a Linux developer who can explicitly install Memories, register a project, start/resume a task in Codex or OpenCode, save meaningful checkpoints and recover context without hand-written MCP setup or lengthy repeated instructions.

Candidate work packages, to detail together at batch approval:

- **Capture adapters:** Validate actual installed harness lifecycle/session capabilities and integrate only supported events. Keep agent-independent core contracts, explicit task association, deduplication, attribution, bounded data capture, recursion prevention and truthful coverage. Automatic capture is opt-in, with a manual checkpoint fallback wherever lifecycle coverage is unavailable. Do not silently enable external extraction.
- **Compact and continuation skills:** Make explicit save/compact/load workflows usable; return a durable continuation artifact before claiming compact succeeded. Preserve scope, source status and uncertainty. Document harness-specific fallback behavior.
- **Minimal installation and onboarding (pulled forward from M3.1):** Provide a Linux-local CLI entry point and explicit install/configure/disable workflow for the supported harnesses and skills, using the existing on-demand core and shared private data root. Preserve existing agent instructions/configuration, support repeat installation without duplicate entries, make planned changes visible, and allow safe removal without deleting checkpoint data. No automatic provider consent or credential modifications.
- **Integrated developer trial:** Use the installed workflow in an actual non-sensitive development task; demonstrate independent sessions across Codex and OpenCode, durable checkpoint/continuation, explicit fallbacks and data isolation. Prefer testing on Memories itself or an owner-authorized personal project, not creating another unrelated fixture milestone.

Dependencies: agree on the capture/skill/installer contracts first; independent harness adapters, skills and installer scaffolding can be implemented in parallel with explicit file ownership. Integrate and validate against the accepted M1/M2.1 contracts before external review.

Acceptance gate: installation/reinstallation/disable and configuration preservation verified; real harness event and fallback coverage recorded; checkpoint durability and project/task separation exercised; no unapproved data capture, provider calls or recursive extraction; cross-agent continuation demonstrated with concise user-facing commands and honest failure/coverage statuses. Explicitly report unsupported harness capabilities rather than inventing them. Reuse existing executor and core; no UI, broad transcript ingestion, refresh/reconciliation, generalized plugin framework or release packaging in this batch. Production-grade installer distribution and packaging remain for release work.

### Batch B — Knowledge Engine (M2.3 + M2.4; proposed)

Combine explicit Git-aware read-only refresh and current-state documentation generation (M2.3) with reconciliation, freshness, supersession and review-required conflict persistence (M2.4). Define shared evidence and state-transition contracts before parallelizing independent work. Preserve source-linked uncertainty, separate historical task knowledge from current docs, avoid unverified promotion, and prove scope, retrieval and freshness behavior with representative evidence. The owner-approved issue #35 scope includes the knowledge browsing, coverage and proposal-review surfaces required to use this documentation; broader project/task explorer work remains in Batch C. Automatic Git watchers remain out of scope.

### Batch C — Local Developer Experience (M3.2; proposed)

React/Vite project/task/checkpoint explorer and read-only documentation browser with FTS5 search. Use the accepted runtime and knowledge contracts; develop independent UI components in parallel. Retain private local access and no implicit refresh or inference. Acceptance includes representative developer navigation, scope isolation, search quality and accessibility.

### Batch D — V1 Completion (remaining M3.1 + M3.3; active, approved as #31)

Memory-only temporary chat, developer conflict review UI, remaining secure local service/distribution packaging and integrated release validation. Reuse the minimal installer from Batch A instead of implementing it twice. Prove upgrade/reinstall, lifecycle, privacy, recovery, cross-project and concurrent-session isolation, and end-to-end cross-agent continuity. Do not defer applicable earlier safety gates to this release batch.

Batch boundaries may be revised with owner approval when evidence justifies it. V1 must still satisfy the PRD, architecture and engineering principles; the faster strategy changes sequencing and review cadence, not product or safety requirements.

## 6. Scope boundaries

**Included when justified by milestones:** cross-agent memory continuity; explicitly invoked skills; evidence-aware checkpointing and capture; SQLite and lexical retrieval; current technical documentation; simple local CLI/UI; safe and observable background work.

**Deferred:** vectors/embeddings, interactive knowledge graph, sophisticated automatic task inference, team/cloud sync, persistent chat, per-project executor override, generic adapter marketplace, automatic Git watchers, documentation version archive.

Do not interpret a deferred item as an implied prerequisite. Add it only after a documented failure of the simpler design and owner approval.

## 7. Codex + GitHub CLI operating procedure

When the owner approves a delivery batch (or explicitly approves a single issue):

1. Run `gh auth status` (do not disclose tokens), `gh repo view`, inspect the approved issue(s) and open PRs. Stop if repository identity/permission or scope is wrong.
2. Read this plan, approved scope and relevant repository docs. Verify accepted prerequisites have merged. Identify within-batch dependencies that need ordered integration.
3. Record the batch's work packages, risks, acceptance checks, file ownership and dependencies. Create in-scope linked issues only when useful; do not require approval of each package or create unrelated future work.
4. Start from updated `main` on a dedicated integration branch. Delegate independent packages in isolated worktrees/branches where available; sequence shared files and migrations. Keep one lead responsible for integration.
5. Run targeted checks during implementation and applicable repository-wide checks on the integrated head. Obtain fresh reviewer context, resolve findings and rerun affected checks before opening a PR. Report independent review availability, all failures, skips, and unsupported cases. Never run live provider calls without consent.
6. Open the integrated PR (or justified coordinated PRs) with `gh pr create --body-file ...` following the PR template. Use `Refs #N` without premature auto-closure. Include acceptance evidence, risk assessment, limitations and remaining decisions.
7. Address in-scope review feedback autonomously; stop for scope/safety decisions or material blockers. Report the final PR(s), head, results and gaps for owner acceptance. No autonomous merge, self-approval, or next-batch start.

Use `gh issue create --body-file ...` for approved batch/work-package tracking; Issue Forms are for UI entry, and CLI-created Markdown issues must contain the relevant fields. Do not guess issue numbers before GitHub assigns them.

## 8. Decision log and review gates

- **Approved foundation:** Agent-agnostic modular monolith, local SQLite/FTS5, explicit retrieval, hybrid capture with verified adapter coverage, single headless worker, final owner review and merge authority.
- **Experimental:** Native session data availability, read-only isolated extraction, cross-agent continuation fidelity, retrieval quality, shared-core coordination.
- **Deferred pending measured need:** Embeddings, interactive graph, advanced auto-task inference and broad adapter support.

**Delivery strategy revision after M2.1:** move from globally serial issue approval to bounded milestone approval, parallel independent packages, internal independent review and risk-based verification. Bring minimal Linux installation/onboarding forward to M2.2 so the team can use Memories in daily development. Keep final owner acceptance, explicit consent, durability, scoping and evidence integrity unchanged. This roadmap does not itself authorize implementation of Batch A.

Update this roadmap and architecture when new evidence requires it. Retain a traceable rationale for major decisions. The owner controls final scope and merges.
