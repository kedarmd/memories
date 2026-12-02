---
name: memories-save
description: Save an attributed Memories checkpoint when requested, or stage an approved bounded lifecycle checkpoint after meaningful progress when capture is enabled.
---

1. Use the current explicit association's `projectId`, `taskId`, `sessionId`, `sessionAgent`, and absolute `workspace`. If scope is missing or mismatched, resolve the association through `memories-start` before saving.
2. Draft a short `summary` and `details` with the task objective, work observed, decisions, checks actually run, open issues, and the next action. Include only approved task data. Keep transcripts, secrets, and unrelated project data out of the payload. Add observed `sources` as `{kind, reference, note?}` entries. Use an empty list when no reference can be given. Mark `coverage.status` as `partial` for a foreground summary and use `coverage.notes` to describe known omissions.
3. Send these fields and a unique `dedupeKey` to `checkpoint_update`. For an interrupted request, retain the exact scope, key, and payload for the retry.
4. Report the checkpoint ID and coverage only after the tool returns a committed `saved` receipt. Report a deliberate skip, a failure, or an unknown outcome as such. Keep source verification as returned. Leave extraction and provider configuration untouched.
5. When the user has explicitly enabled lifecycle capture and asks for capture with this save, present the exact bounded draft for approval before staging it. The user must approve that specific summary and its sources. Use the active association's native session ID, harness, and absolute workspace, plus the same project/task, summary, details, partial coverage, and observed sources. Add `approved: true` and omit `dedupeKey`. Send this JSON to `memories capture-stage` (or `memories capture-stage --data-dir DIR` for a configured non-default data root). Report `staged` as pending only. Do not claim it is saved until the harness event returns a receipt or a scoped briefing confirms it. If the session uses an alias, the user declines this draft, or capture is not enabled, skip staging. Do not retry an old staged draft after switching tasks. Discard it with `memories capture-discard` before changing scope.

If MCP is unavailable, send the same JSON on standard input to `memories checkpoint-update` using the installation's configured data root.
