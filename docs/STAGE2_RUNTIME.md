# Stage 2 shared core and MCP runtime

Stage 2 routes the Stage 1 CLI operations and MCP tools through one on-demand core for each canonical configured data root. The core reuses Stage 1's `MemoriesStore`, Drizzle migrations, and SQLite database. It adds no tables to the knowledge database and does not implement extraction, task/session association, or automatic capture.

## Protocol and adapters

`@modelcontextprotocol/sdk` is pinned to the official TypeScript SDK **1.32.2** ([release](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v1.32.2)). This release was selected because its single package provides both real stdio client/server transports and the legacy MCP `initialize` handshake with version negotiation (the SDK's 2025-11-25 protocol revision family). The official v2 SDK was considered; it splits client/server packages and adds a newer discovery flow. Stage 2 keeps the narrow, maintained v1 surface that directly proves the initialize-based host contract. Revisit the SDK major version through a separately validated protocol change. Each stdio server process is a thin adapter. It exposes `register_project`, `task_create`, `checkpoint_save`, and `task_load`; arguments are Zod-validated and the same schemas are applied again by the shared Stage 1 storage service. Application failures are MCP tool results with `isError: true` and structured error codes. Unknown tool names and malformed JSON-RPC are handled by the MCP SDK.

CLI commands also call the same shared core. There is no normal CLI path that opens a second knowledge database or writes directly. Stage 1 `MemoriesStore` remains the persistence implementation inside the elected core. The only direct store opens are maintenance/test paths and the accepted Stage 1 migration tests.

The read-only MCP resource `memories://runtime/identity` exposes the connected core's random instance ID, PID, canonical data root, and endpoint protocol version. It contains no stored project data. A separate endpoint identity check prevents a socket hash collision or stale incompatible endpoint from being treated as this root's core.

## Startup, ownership, and lifecycle

Linux is the only supported and tested runtime platform in this stage. A client canonicalizes its configured root, hashes that path, and connects to one Unix-domain socket under `${TMPDIR}/memories-${uid}/`. That app-specific directory is created mode `0700`; an existing directory must already be a current-user-owned private directory and is never chmodded. The socket is mode `0600`. The small `.memories-core-owner.sqlite` file is coordination metadata only, mode `0600`, inside the Stage 1 private data root; it contains no project/task/checkpoint records.

Core candidates hold `BEGIN IMMEDIATE` on the ownership SQLite database for their lifetime. SQLite releases this ownership after abrupt process death. Candidates serialize stale endpoint recovery: they preserve any accepting or indeterminate socket, and only the lock holder unlinks an endpoint after a connection probe returns `ECONNREFUSED`. Identity handshakes and startup are bounded to 5 seconds; an individual IPC request is bounded to 10 seconds. Each core accepts at most 32 client sockets and 64 in-flight IPC requests. IPC frames are limited to 128,000 request bytes and 4,000,000 response bytes. A client that exceeds a frame limit is disconnected.

The core stays up while a CLI request, MCP adapter connection, or in-flight request uses it. After all client sockets close and work settles, it exits after a 1 second idle grace. A stdio adapter holds one persistent IPC socket until its MCP client disconnects. A failed core connection is surfaced as an error; a new MCP/CLI process can elect a replacement. A committed checkpoint is not rolled back by cancellation or process termination. If MCP cancellation arrives before the database operation starts, the operation is canceled and returns no receipt. If cancellation arrives after the synchronous SQLite commit, the MCP caller can receive a cancellation error while the record is present; a retry with the same scoped idempotency key returns that original record.

## Data, trust, and limits

The threat model is one OS user. File and socket permissions exclude other local users, but any process running as the same user can inspect data, connect to the socket, or interfere with files. There is no per-client authentication, multi-user authorization, external network listener, remote inference, model call, secret storage, or provider integration. The MCP adapter only uses stdio. Only the app-specific temporary endpoint directory receives explicit permission handling; unrelated directories are not changed.

The endpoint protocol currently has version `1`; incompatible versions and mismatched canonical roots are rejected. The MCP SDK owns MCP framing, initialization/version negotiation, tool discovery/calls, JSON-RPC errors, and stdio disconnect lifecycle. The local core IPC is a small private newline-delimited JSON protocol; it is not exposed as an agent-facing protocol. Native SQLite (`better-sqlite3`) remains a packaging consideration for a future installer; Stage 2 tests use the repository's Linux Node installation and do not claim portable native packaging.

## Reproduction

Tested on Linux x86_64 with Node.js `v24.21.0`, `@modelcontextprotocol/sdk` `1.32.2`, and the existing Drizzle/SQLite Stage 1 storage dependency. The suite uses only synthetic values and fresh mode-`0700` temporary data roots. No project source, credentials, private repository, network service, or inference provider is used by tests.

```sh
npm ci
npm run test:mcp
npm test
npm run check
npm run build
npm run db:check
npm run db:generate
git diff --check
```

To configure an MCP host, launch `node --experimental-strip-types /path/to/memories/src/mcp.ts --data-dir /path/to/private/memories-data` as a stdio server. Normal CLI examples remain in [Stage 1 CLI](STAGE1_CLI.md); those commands now use this shared core. For diagnostics, inspect stderr for adapter failures and read `memories://runtime/identity` through the connected MCP client. The protocol stream uses stdout exclusively; the adapter writes diagnostics to stderr.

## Recovery and troubleshooting

- **Startup exceeds 5 seconds:** check that the data root is a current-user-owned private directory and that the app-specific socket directory is private. A live but silent endpoint is preserved rather than unlinked; close its owner and retry after it exits.
- **Stale socket after SIGKILL:** the next owner-lock holder probes it, confirms connection refusal, removes that stale endpoint, and binds a replacement. Do not manually remove a socket while a core is live.
- **Core request timeout or disconnect:** no successful receipt is emitted without a response. Reconnect with a new CLI/MCP process. For checkpoint saves, retry with the same project/task/key to discover whether a commit completed before disconnect.
- **MCP stdout contains non-protocol text:** launch the stdio adapter directly without wrapping it in a command that prints banners to stdout. Application diagnostics belong on stderr.

## Evidence and limits

The process-level integration suite starts two independent OS processes, each using the official MCP `Client` and `StdioClientTransport`, and a separate CLI process against simultaneous cold startup. It exercises initialization, discovery, tool calls, structured errors, explicit-scope negatives, same-scope concurrent MCP retries, a Stage 1-populated database, cancellation on both sides of commit, SIGKILL, concurrent replacement, incompatible identities, a slow accepting endpoint, and request/response bounds. It confirms one core identity while all three clients overlap and verifies checkpoint IDs/provenance survive restart.

Validation was run on Linux x86_64, Node.js `v24.21.0`, SQLite `3.54.1`, and `better-sqlite3` `13.2.0`:

| Command | Result |
|---|---|
| `npm run test:mcp` | Passed: 6/6 real MCP/runtime integration cases, 0 skipped. |
| `npm run check` | Passed. |
| `npm run build` | Passed. |
| `npm run db:check` | Passed. |
| `npm run db:generate` | Passed; no schema changes, no migration generated. |
| `npm audit --omit=dev` | Passed; 0 production vulnerabilities reported. |
| `git diff --check` | Passed. |
| `npm test` | 37/38 passed on the full run; the unchanged F5 fake-worker timing test timed out waiting for a 1.5-second job to be observed as `running`. All Stage 1 storage/migration and Stage 2 tests passed in that run. This full run preceded the final extra Stage 2 identity/concurrent-retry/idle assertions; the final `test:mcp`, typecheck, and build were rerun afterward. Reproduce the F5 case alone with `node --experimental-strip-types --test --test-name-pattern='independent clients share one on-demand core' --test-reporter=spec tests/runtime-f5.test.ts`. |

`npm test` runs test files serially so independent process-level suites do not create avoidable concurrent startup load. The F5 timeout above also reproduces alone on this machine; Stage 2 did not modify `src/runtime-f5.ts` or `tests/runtime-f5.test.ts`.

This is Linux-only protocol/runtime evidence, not cross-agent workflow acceptance or production installer support. Stage 3 still requires its separately approved scope and owner review; the Stage 2 runtime evidence does not itself approve or implement Stage 3. macOS, Windows, hostile same-user isolation, long synchronous SQLite operations, power-loss durability beyond SQLite's configured commit behavior, and packaging on other Node distributions remain unverified.
