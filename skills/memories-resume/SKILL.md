---
name: memories-resume
description: Resume one explicitly selected Memories task in a fresh coding session when the user requests it.
---

1. Resolve the exact project ID and task ID from the user. Use the current absolute workspace and harness (`codex` or `opencode`). Use the fresh session's native ID if available and accepted by the tool. Otherwise create a unique local alias and label it as an alias. Call `session_associate` with those five fields. Retain the confirmed association for subsequent commands.
2. Call `task_briefing` with `projectId`, `taskId`, and this session's `sessionId`. Use this scoped packet for continuation. Stop on scope errors or an empty briefing and report the result.
3. Surface checkpoint coverage, truncation and omissions, and unverified references. Verify uncertain claims against source before relying on them. Continue the bounded work requested by the user.

If MCP is unavailable, pass equivalent JSON on standard input to `memories session-associate` and `memories task-briefing` using the installation's configured data root.
