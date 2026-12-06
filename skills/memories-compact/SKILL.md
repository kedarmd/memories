---
name: memories-compact
description: Prepare a durable Memories handoff when the user explicitly asks to compact or move this task to a fresh session.
---

1. Load the installed `memories-save` skill and follow its checkpoint procedure, including its fresh task briefing and `lifecycleVersion` requirement. Keep the exact version in the compacted checkpoint payload; a stale save must be prepared again from a fresh briefing rather than silently updating the old draft. Include enough context for the next session to act, especially the next bounded action, unresolved uncertainty, and source references.
2. After a committed `saved` receipt, call `task_briefing` (or `memories task-briefing` with JSON on standard input) with the current `projectId`, `taskId`, and `sessionId`. Confirm the packet includes the checkpoint and report any coverage or omissions. Stop if saving or confirming the handoff fails.
3. Give the user the project ID and task ID and the instruction `Use memories-resume for PROJECT_ID / TASK_ID` for a fresh session in either harness. Keep the checkpoint body in Memories.

Fresh-session continuation is the supported skill path. Native compaction belongs to the harness. If the current interface exposes a verified native compaction action, the user may invoke it after the handoff is confirmed. Claim completion only from an observed harness result.
