# Where the raw evidence is

The notes in this folder cite raw recordings in `artifacts/`. They were tracked while the work went on: 142 files, 1.67
million lines, 63 MB. They are generated, so they are no longer in the tree. **All of them are in the tag
`rust-single-engine-7eb900e`:**

```sh
git show rust-single-engine-7eb900e:artifacts/rust-semantic-differential-current-head.json
git ls-tree -r --name-only rust-single-engine-7eb900e artifacts
```

The scripts that wrote them, which need both engines, are in the tag `rust-dual-engine-c15a5e9`.

## Recordings of the two engines side by side

`rust-semantic-differential-<name>.json`: sampled member accesses in NPSP, NebulaLogger, fflib-apex-common and
apex-recipes, asked of the TypeScript engine and of the Rust design of the time. A revision with `+` had uncommitted
changes. Each file also lists every query that matched and up to 80 examples per corpus that did not.

| Name | Engine | Queries | Same | TypeScript only | Rust only | Different | TypeScript ambiguous |
|---|---|---|---|---|---|---|---|
| `layout` | `2da6b85+` | 47,525 | 9,694 | 9,733 | 0 | 26 | 95 |
| `continuation` | `2da6b85+` | 47,525 | 9,718 | 9,709 | 0 | 26 | 95 |
| `for-each` | `2da6b85+` | 47,525 | 9,913 | 9,514 | 0 | 26 | 95 |
| `enum` | `2da6b85+` | 47,525 | 10,049 | 9,378 | 0 | 26 | 95 |
| `classified` | `2da6b85+` | 47,525 | 10,212 | 9,215 | 0 | 26 | 95 |
| `current` | `3e258c6` | 47,525 | 10,212 | 9,215 | 0 | 26 | 95 |
| `nested-types` | `2da6b85+` | 47,525 | 10,212 | 9,215 | 0 | 26 | 95 |
| `platform` | `ae0d1b7+` | 47,525 | 11,272 | 8,146 | 0 | 35 | 95 |
| `casts` | `bf18d06+` | 47,525 | 11,273 | 8,166 | 0 | 14 | 95 |
| `root-causes-final` | `d7b98e9+` | 47,525 | 12,646 | 6,793 | 2 | 14 | 95 |
| `after-receiver-fixes` | `bb95d07+` | 47,525 | 15,857 | 3,582 | 2 | 19 | 95 |
| `current-head` | `2a9128c` | 47,525 | 19,142 | 306 | 2 | 0 | 95 |
| `current-head-54543b4` | `54543b4` | 47,525 | 19,142 | 306 | 2 | 0 | 95 |
| `with-source-metadata` | `3eb8388+` | 47,525 | 19,142 | 306 | 2 | 0 | 95 |

They sampled member accesses only. `pnpm baseline:compare --base rust-dual-engine-c15a5e9` replaced them. It covers every
kind of answer, and the current engine gives the same ones ([benchmarking](../../benchmarking.md)).

## The rest

| Files | What | Summarised in |
|---|---|---|
| `performance/*` (118) | Benchmark runs of each engine, one process per file, and four summaries | [performance checkpoint](performance-checkpoint-2026-12-20.md), [experiment backlog](performance-experiment-backlog.md) |
| `rust-semantic-invalidation-corpus-*` (8) | Bodies recomputed after an edit, by the dependency graph since removed | [invalidation evidence](semantic-invalidation-evidence.md) |
| `rust-semantic-operations-*` (2) | Pass marks of a fixture run | not needed |
