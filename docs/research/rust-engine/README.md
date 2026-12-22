# How the Rust engine was built

Working notes of 2026-12-16 to 2026-12-21, kept as they were written: plans, checkpoints, experiments and
measurements from the migration of Apex to Rust. **None of them describes the current code.** They name modules,
settings and scripts that no longer exist, and call the TypeScript engine the default. For what is there now, see
[architecture](../../architecture.md#the-apex-engine) and [decision 9](../../decisions/0009-rust-first-engine.md).

Both engines, and the scripts that compared them, are in the tag `rust-dual-engine-c15a5e9`.
`pnpm baseline:compare --base rust-dual-engine-c15a5e9` compares its answers with the working tree's.

The raw recordings the notes cite are in a tag: see [evidence](evidence.md).

| Notes | About |
|---|---|
| `initial-plan`, `initial-todo`, `intelligence-engine-plan`, `migration-roadmap` | The plans, in order |
| `intelligence-engine`, `intelligence-engine-checkpoint-*`, `intelligence-engine-remaining-work` | The semantic workspace as it grew |
| `semantic-parity`, `semantic-ownership`, `declaration-ownership-checkpoint-*` | What each engine answered, and which owned it |
| `migration-readiness`, `internal-promotion-checkpoint-*`, `m3-default-integration-backlog-*`, `production-readiness-*`, `legacy-removal-plan` | The gates and the way to a single engine |
| `performance-*`, `ownership-benchmark-*`, `structural-reuse-benchmark-*`, `syntax-delta-benchmark-*` | Measurements, of designs since removed |
| `incremental-architecture-research`, `semantic-invalidation-evidence` | Incremental computation: cached bodies and a dependency graph, both since removed |
