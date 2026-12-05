# Issue #35 knowledge-generation evaluation

## Vihar pinned revision

The provider-backed run used Vihar commit `df2e9e7c4abcf55ff9ce9f535bf2798added9e83` and the configured `codex-cli` provider with model `gpt-6.2-astra`. The temporary checkout and database were isolated; the source checkout was not changed.

The original issue report records an earlier V1 result of 6 topics, 13 citation ranges across 7 paths, with 11 files sent to the provider. Its exact input, runtime, and cost were not retained. A separate V1 audit snapshot in the implementation notes records 5 flat documents, 10 ranges across 6 paths, and 12 input files (19,884 bytes); its exact repository revision and input are also not retained. These are distinct historical observations, not a reproducible baseline.

| Measure | First successful unscoped pass | Fresh unscoped pass | Targeted continuation |
| --- | ---: | ---: | ---: |
| Inventory | 20 files, 6 analysis groups | 20 files, 6 analysis groups | 20 files |
| Source files in provider input | 10 | 10 | 1 (`src/world/createWorld.ts`) |
| Provider input | 20,874 bytes | 20,874 bytes | 5,017 bytes |
| Output | 3 hierarchical topics | 3 hierarchical topics | 1 existing topic updated |
| Citation ranges / distinct cited paths | 14 / 9 | 14 / 9 | 2 / 1 |
| Provider time / output bytes | 40.2 s / 5,590 | 34.7 s / 5,482 | 15.2 s / 1,926 |
| Provider cost | Not exposed by the executor/audit | Not exposed | Not exposed |

The new proposal connected project startup, world/terrain creation, player movement, camera-relative controls, and tests. Its topics were a project prototype overview, valley geometry and placement, and walker movement/camera modes. Citations included implementation and test files. For the representative question “What creates the initial world/avatar?”, the proposal connected the README, main entry point, architecture, and avatar code; the retained V1 audit notes say the older output did not cite the entry point or world implementation. For “Where are terrain height and spawn placement tied?”, the new topic cited terrain and world creation code plus a test. For “How does camera-relative movement get tested?”, it connected movement, avatar/camera, and movement-test evidence. These are qualitative evidence-coverage checks, not scored answers from fresh agents. Inputs differed and the V1 records are incomplete, so no controlled quality improvement is claimed.

The fresh evaluation database started with no accepted topics. The successful first pass remained `review-required`; it was not verified or accepted documentation. Inventory was complete for the pinned tree, while provider input and documentation were partial. The first batch supplied 10 source files; files outside that batch and text omitted by excerpt/redaction bounds were disclosed. Cost could not be measured with the configured executor.

To inspect accumulation, one disposable database accepted the first proposal only to drive the next deterministic unscoped batch. That documentation/configuration batch ended without a valid proposal (32.4 seconds; no output byte count). Another fresh run also ended its first provider attempt without a valid proposal (34.4 seconds). A third isolated run succeeded on both an unscoped first pass and a targeted continuation over `src/world/createWorld.ts`. The continuation reused the `valley-geometry` key and its `scenic-prototype` parent, but narrowed the topic to two ranges in that one file. The review payload contained the old accepted text and listed four previously cited paths omitted by the new proposal (`src/world/terrain.ts`, `src/player/Avatar.ts`, `src/world/terrain.test.ts`, and `README.md`). The continuation remained proposed-unverified; it was not accepted. This demonstrates that the UI receives enough information to expose a narrowing before acceptance. It does **not** establish that provider-generated incremental content preserves all useful claims or that quality improves; a reviewer must decide whether the narrower replacement is supported and sufficient. The same explicit previous-version and omitted-source behavior is covered by a deterministic cross-file regression.

## Multi-module fixture

`tests/knowledge-provider-input.test.ts` builds a synthetic 11-file repository spanning TypeScript, Python, Rust, Go, Java, C#, Ruby, PHP, and Markdown. Path metadata forms six internal groups; a four-group / seven-path batch leaves the remaining four paths for a later batch. The test validates a cross-file invoice/settlement proposal with exact pinned citation ranges and checks that the manifest identifies out-of-batch paths.

This fixture uses a canned proposal with the real bounded-input and proposal validators. It demonstrates language-independent grouping, staged coverage, and cross-file citation enforcement. It does not measure model factuality, generated depth, duplication, runtime, cost, or retrieval quality.

## Limits of this evaluation

- One provider run on one pinned repository revision is not a general quality or cost benchmark.
- The synthetic fixture validates the analysis boundary and citation contract, not provider generation quality.
- Comparative fresh-agent question answering and retrieval usefulness were not measured. Existing search and source-observation regression tests validate scope, ranking, freshness, result bounds, and labeling, but do not establish an end-to-end answer-quality improvement.
- The provider-backed workflow fixture uses canned output. The separate targeted Vihar continuation used the real configured provider on the pinned revision, but only one accepted topic was used as its review base and the new proposal remained unaccepted; it is not a model quality benchmark.
- No rendered browser review screenshot or interactive larger-repository session was captured. Review-size behavior is covered by deterministic tests, including relevance selection with more than 24 stored topics.
- Provider cost is unavailable from the configured execution/audit interface.

These limitations do not change the human-review and coverage requirements of this implementation. Comparative answer scoring, rendered UI inspection, and provider cost measurement remain unverified.
