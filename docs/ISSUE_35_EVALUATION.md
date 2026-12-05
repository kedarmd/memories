# Issue #35 knowledge-generation evaluation

## Vihar pinned revision

The provider-backed run used Vihar commit `df2e9e7c4abcf55ff9ce9f535bf2798added9e83` and the configured `codex-cli` provider with model `gpt-6.2-astra`. The temporary checkout and database were isolated; the source checkout was not changed.

The original issue report records an earlier V1 result of 6 topics, 13 citation ranges across 7 paths, with 11 files sent to the provider. Its exact input, runtime, and cost were not retained. A separate V1 audit snapshot in the implementation notes records 5 flat documents, 10 ranges across 6 paths, and 12 input files (19,884 bytes); its exact repository revision and input are also not retained. These are distinct historical observations, not a reproducible baseline.

| Measure | Bounded semantic proposal |
| --- | ---: |
| Inventory | 20 files, 6 analysis groups |
| Source files in provider input | 10 in the first bounded batch |
| Provider input | 20,874 bytes |
| Output | 3 hierarchical topics |
| Citation ranges / distinct cited paths | 14 / 9 |
| Provider audit time | 40.2 seconds |
| Provider cost | Not exposed by the executor/audit |

The new proposal connected project startup, world/terrain creation, player movement, camera-relative controls, and tests. Its topics were a project prototype overview, valley geometry and placement, and walker movement/camera modes. Citations included implementation and test files. For the representative question “What creates the initial world/avatar?”, the proposal connected the README, main entry point, architecture, and avatar code; the retained V1 audit notes say the older output did not cite the entry point or world implementation. For “Where are terrain height and spawn placement tied?”, the new topic cited terrain and world creation code plus a test. For “How does camera-relative movement get tested?”, it connected movement, avatar/camera, and movement-test evidence. These are qualitative evidence-coverage checks, not scored answers from fresh agents. Inputs differed and the V1 records are incomplete, so no controlled quality improvement is claimed.

The fresh evaluation database started with no accepted topics. The successful first pass remained `review-required`; it was not verified or accepted documentation. Inventory was complete for the pinned tree, while provider input and documentation were partial. The first batch supplied 10 source files; files outside that batch and text omitted by excerpt/redaction bounds were disclosed. Cost could not be measured with the configured executor.

To inspect accumulation, the evaluation harness accepted the first proposal only inside its disposable database, then ran the next deterministic unscoped batch. That second batch supplied the documentation/configuration groups but ended without a valid proposal (about 32 seconds; no output byte count was recorded). A separate fresh run also ended its first provider attempt without a valid proposal (about 34 seconds). No accepted incremental real-provider result was available to inspect, so this evaluation does **not** establish that real provider runs accumulate knowledge reliably. The deterministic workflow regression does verify that a later narrow proposal for an existing topic carries the old version and omitted prior source paths into the human review payload.

## Multi-module fixture

`tests/knowledge-provider-input.test.ts` builds a synthetic 11-file repository spanning TypeScript, Python, Rust, Go, Java, C#, Ruby, PHP, and Markdown. Path metadata forms six internal groups; a four-group / seven-path batch leaves the remaining four paths for a later batch. The test validates a cross-file invoice/settlement proposal with exact pinned citation ranges and checks that the manifest identifies out-of-batch paths.

This fixture uses a canned proposal with the real bounded-input and proposal validators. It demonstrates language-independent grouping, staged coverage, and cross-file citation enforcement. It does not measure model factuality, generated depth, duplication, runtime, cost, or retrieval quality.

## Limits of this evaluation

- One provider run on one pinned repository revision is not a general quality or cost benchmark.
- The synthetic fixture validates the analysis boundary and citation contract, not provider generation quality.
- Comparative fresh-agent question answering and retrieval usefulness were not measured. Existing search and source-observation regression tests validate scope, ranking, freshness, result bounds, and labeling, but do not establish an end-to-end answer-quality improvement.
- The provider-backed fixture for the refresh workflow uses canned output. It checks refresh progression and that a later narrower proposal surfaces the prior accepted text and omitted citations for review, but it does not measure real-provider incremental accumulation.
- No rendered browser review screenshot or interactive larger-repository session was captured. Review-size behavior is covered by deterministic tests, including relevance selection with more than 24 stored topics.
- Provider cost is unavailable from the configured execution/audit interface.

The remaining limitations should be addressed with additional approved evaluation runs; they do not change the human-review and coverage requirements of this implementation.
