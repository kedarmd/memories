# Issue #35 knowledge-generation evaluation

## Vihar pinned revision

The provider-backed run used Vihar commit `df2e9e7c4abcf55ff9ce9f535bf2798added9e83` and the configured `codex-cli` provider with model `gpt-6.2-astra`. The temporary checkout and database were isolated; the source checkout was not changed.

| Measure | Previous V1 run | Bounded semantic proposal |
| --- | ---: | ---: |
| Inventory | 20 files | 20 files, 6 analysis groups |
| Source files in provider input | 12 | 10 in the first bounded batch |
| Provider input | 19,884 bytes | 20,684 bytes |
| Output | 5 flat documents | 3 hierarchical topics |
| Citation ranges / distinct cited paths | 10 / 6 | 14 / 9 |
| Provider audit time | Not recorded | 35.5 seconds |
| Provider cost | Not available | Not exposed by the executor/audit |

The new proposal connected project startup, world/terrain creation, player movement, camera-relative controls, and tests. Its topics were a project prototype overview, valley geometry and placement, and walker movement/camera modes. Citations included implementation and test files. The earlier run produced more top-level summaries, but mostly shallow summaries and did not cite the main entry point or world implementation. These are single runs with different bounded inputs, so the comparison is qualitative rather than a controlled model benchmark.

The result remains `review-required`; it is not verified or accepted documentation. Inventory was complete for the pinned tree, while provider input, documentation, and verification coverage were correctly partial. The first batch supplied 10 source files; files outside that batch and text omitted by excerpt/redaction bounds were disclosed. Cost could not be measured with the configured executor.

## Multi-module fixture

`tests/knowledge-provider-input.test.ts` builds a synthetic 11-file repository spanning TypeScript, Python, Rust, Go, Java, C#, Ruby, PHP, and Markdown. Path metadata forms six internal groups; a four-group / seven-path batch leaves the remaining four paths for a later batch. The test validates a cross-file invoice/settlement proposal with exact pinned citation ranges and checks that the manifest identifies out-of-batch paths.

This fixture uses a canned proposal with the real bounded-input and proposal validators. It demonstrates language-independent grouping, staged coverage, and cross-file citation enforcement. It does not measure model factuality, generated depth, duplication, runtime, cost, or retrieval quality.

## Limits of this evaluation

- One provider run on one pinned repository revision is not a general quality or cost benchmark.
- The synthetic fixture validates the analysis boundary and citation contract, not provider generation quality.
- Comparative fresh-agent question answering and retrieval usefulness were not measured. Existing search and source-observation regression tests validate scope, ranking, freshness, result bounds, and labeling, but do not establish an end-to-end answer-quality improvement.
- Provider cost is unavailable from the configured execution/audit interface.

The remaining limitations should be addressed with additional approved evaluation runs; they do not change the human-review and coverage requirements of this implementation.
