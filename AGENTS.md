# Memories — Agent Working Agreement

Read `docs/PRD.md`, `docs/ARCHITECTURE.md`, `docs/ENGINEERING_PRINCIPLES.md`, `docs/SPIKE_PLAN.md`, and `docs/IMPLEMENTATION_PLAN.md` before making architectural changes.

## Engineering boundaries

- Do not infer that Codex or OpenCode-specific capabilities are universal. Core contracts remain agent-independent.
- Implement only the requested spike or approved milestone. Never implement deferred features proactively.
- Use strict TypeScript, Drizzle/SQLite, Zod at external boundaries, and Effect for orchestration.
- Preserve repository and user data; no unapproved edits to agent instruction files and no code modifications during read-only refresh/extraction.
- Do not assert that a checkpoint has been extracted when it is only persisted or queued.
- Preserve citations and uncertainty; do not invent file paths, line ranges, commits, or source evidence.
- Run tests and report precisely what was validated, what failed, and what remains unverified.

## Milestone-driven delivery workflow

- Use GitHub Issues for approved outcomes and GitHub PRs for review evidence. The roadmap is `docs/IMPLEMENTATION_PLAN.md`; do not maintain a duplicate progress tracker.
- Obtain explicit owner approval of a bounded delivery batch (scope, acceptance gates, exclusions and dependencies). A roadmap entry or issue alone is not authorization. Once approved, Codex may plan, create and execute its constituent work packages without asking for approval at every internal step. Do not start another batch before owner acceptance.
- Before editing, use `gh` to verify the repository, approved scope, prerequisites, and open PR state. Read referenced docs; stop on unresolved conflicts.
- Act as lead orchestrator: identify dependency order and file ownership; parallelize independent work packages with available subagents in isolated branches/worktrees. Sequence shared contracts, migrations and overlapping edits; integrate centrally and validate the combined result. If subagents are unavailable, implement serially without additional approval gates.
- Prefer one integrated, reviewable PR per delivery batch; split independently risky or oversized changes into coordinated PRs only when justified. Never merge unapproved dependencies or represent unmerged prerequisites as released. Use `Refs #N` and preserve owner acceptance of issues.
- Before requesting external review, run a separate reviewer pass against the approved acceptance criteria, diff, and tests (fresh reviewer context where available). Resolve actionable findings autonomously, rerun affected checks, and report unresolved risks. Do not claim independent review if only self-review was possible.
- Apply risk-based review: high-risk persistence, migrations, process lifecycle, security, privacy, consent, and configuration/data-changing paths retain rigorous negative/failure tests and independent review; medium-risk adapters, retrieval and business logic require targeted automated/integration checks and internal review; low-risk documentation, presentation and CLI ergonomics need proportionate checks. Classify by behavior, not file type. Preserve all applicable engineering gates.
- Iterate on review feedback without waiting for owner approval unless it changes scope, architecture, security/privacy boundaries, provider consent, or risks existing data. Stop for genuine blockers or decisions beyond the approved batch; do not manufacture success.
- Codex may create branches, commits, in-scope issues and PRs; may suggest scope changes; and must **not** self-approve, merge PRs, close an issue as accepted, or silently expand the approved batch. The owner controls final acceptance and merges.
- Treat `AGENTS.md` as workflow guidance, not a security boundary. GitHub permissions and branch protection enforce permissions if needed.
