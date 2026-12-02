---
name: memories-save
description: Save an attributed Memories checkpoint when the user explicitly asks to record progress on the active task.
---

1. Use the current explicit association's `projectId`, `taskId`, `sessionId`, `sessionAgent`, and absolute `workspace`. If scope is missing or mismatched, resolve the association through `memories-start` before saving.
2. Draft a short `summary` and `details` with the task objective, work observed, decisions, checks actually run, open issues, and the next action. Include only approved task data. Keep transcripts, secrets, and unrelated project data out of the payload. Add observed `sources` as `{kind, reference, note?}` entries. Use an empty list when no reference can be given. Mark `coverage.status` as `partial` for a foreground summary and use `coverage.notes` to describe known omissions.
3. Send these fields and a unique `dedupeKey` to `checkpoint_update`. For an interrupted request, retain the exact scope, key, and payload for the retry.
4. Report the checkpoint ID and coverage only after the tool returns a committed `saved` receipt. Report a deliberate skip, a failure, or an unknown outcome as such. Keep source verification as returned. Leave extraction and provider configuration untouched.

If MCP is unavailable, send the same JSON on standard input to `memories checkpoint-update` using the installation's configured data root.
