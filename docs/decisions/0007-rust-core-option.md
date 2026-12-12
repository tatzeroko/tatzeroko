# 7. A shared Rust core as a future option

Status: **accepted as a future option** (2026-12-11). It is not an approved migration. Core stays in TypeScript
until a separate decision adopts Rust for a specific part. [Decision 8](0008-rust-workspace.md) sets up the
workspace and its conformance contract.

**Amended** (2026-12-11) by [decision 9](0009-rust-first-engine.md): Rust is now the direction for Tatzeroko's
computation, migrated one subsystem at a time. This record stays as the option first accepted and its evidence.

## Decision

Rust is an accepted potential second implementation language. A shared Rust core, with native (napi) and
WebAssembly bindings, is the preferred shape if Tatzeroko adopts it. No single threshold triggers adoption. Each
proposal is judged on all of these together:
- correctness and robustness;
- maintainability and architectural quality;
- memory and performance;
- distribution;
- long-term extensibility.

The current TypeScript implementation is not a decision against Rust.

## Evidence

Four experiments measured this: A (tokenizer), B (body reader), C (Rust slice) and D (production feasibility).
Their code, fixtures and benchmarks are kept runnable in the maintainer's checkpoints.

- **Representation.** A structure-of-arrays tree takes 6 bytes per token and 18 per node, with about 25
  allocations per file. Retention stays flat across revisions. Arena, interner and small-vector crates did not do
  better. TypeScript core already uses the same layout in typed arrays.
- **Speed.**
  - Indexing NPSP from memory takes 39–51 ms in Rust and 91–105 ms in TypeScript.
  - Rayon scales 6.8–8.1× at 8 threads.
  - Queries take microseconds. The largest gaps to TypeScript were algorithmic and are fixed
    in TypeScript: #187, and #190 in progress.
- **Delivery.**
  - Native: 0.73 MB per platform; loading in Electron has not been tested.
  - WebAssembly: 1.25 MB, one artifact, about 2× slower than native, and it runs in VS Code for the web.
- **Correctness.** Every defect on either side was a logic error. Each was found by differential testing against
  a second implementation, not prevented by either language. Differential harnesses are therefore a precondition
  of any migration.

## Consequences

- Core keeps the boundaries that make a port possible:
  - facts are pure functions of path and text;
  - indexes are fed, never read files;
  - compact typed-array representations ([decision 6](0006-shared-core.md)).
- A first Rust step would run beside TypeScript and compare answers in tests on the corpora of
  `scripts/core-baseline.mjs`, never in users' editors, before it answers anything.
- Not decided:
  - which part comes first;
  - native, WebAssembly or both, and for which platforms;
  - whether VS Code for the web is a target.
