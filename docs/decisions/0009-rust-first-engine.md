# 9. A Rust-first computational engine with a thin TypeScript integration layer

Status: **accepted** (2026-12-11). Amends [decision 7](0007-rust-core-option.md): Rust is the direction for
Tatzeroko's computation, not only an option. Builds on [decision 8](0008-rust-workspace.md), whose workspace,
bindings and conformance contract stay.

## Decision

- **One authoritative engine.** Tatzeroko's computation over source and metadata (syntax, facts, indexes and the
  questions answered from them) moves into one platform-independent Rust engine, `crates/tatzeroko-core`. It
  stays pure: hosts read files and feed it, as [decision 7](0007-rust-core-option.md) requires of core today.
- **Two bindings over it.** napi-rs for native Node.js integration; wasm-bindgen for portable WebAssembly. Both
  only convert values.
- **TypeScript integrates.** TypeScript keeps host integration: the language server and LSP, the VS Code
  extension, the tsserver plugin, Salesforce authentication, networking, configuration, file access and
  scheduling.
- **Backends.**
  - The native build is preferred automatically on supported platforms, once the subsystem passes the
    [reliability gates](#reliability-gates).
  - WebAssembly is the portable computational backend: where no native build loads, and in hosts that cannot
    load one.
  - The independent TypeScript implementation of a subsystem is a transitional fallback, not a permanent
    requirement.
- **Incremental migration.** Coherent subsystems move one at a time, each with its own evidence. Rust-first is
  not a reason to rewrite TypeScript integration code, or to move code that is not computation.
- **Objectives.** Correctness, reliability, maintainability, portability and performance are all architectural
  objectives. A migration step states its effect on each, and does not trade one away silently.
- **Incremental-computation frameworks**, such as Salsa, are research candidates, not adopted dependencies.
  Adopting one needs its own decision.

## Until a subsystem passes the gates

[Decision 8](0008-rust-workspace.md)'s arrangement holds for it:
- TypeScript core is the reference for well-formed code, and the default;
- Rust answers in editors only behind an explicit setting;
- a native build that cannot load or fails falls back to TypeScript.

## Apex: one engine (2026-12-21)

All of Apex moved, on the migration branch: syntax, facts, resolution, inline SOQL and every question about them.
The TypeScript implementation is removed, and [architecture](../architecture.md#the-apex-engine) describes what
replaced it. For Apex this supersedes the section above and the fallback of
[decision 8](0008-rust-workspace.md):
- **Native, then WebAssembly, then nothing.** Where neither loads, or the engine fails, Apex questions get no answer
  and the status says why. There is no second implementation to answer instead.
- **The reference is a tag.** `rust-dual-engine-c15a5e9` holds the last revision with both engines.
  `pnpm baseline:compare --base rust-dual-engine-c15a5e9` builds it and compares answers record by record.
  The resolver's contract tests are recorded from it (`crates/tatzeroko-core/tests/data/`).
- **No cache and no dependency graph.** An earlier Rust design kept every body in memory, and a graph of what depended
  on what. Resolving at the question proved simpler and needs neither, so both were removed.

This is **not a release decision**. The resource gate below, with the budgets in
[benchmarking](../benchmarking.md#budgets), still decides whether this can be released.

## Reliability gates

A subsystem's native build becomes the automatic default only when its evidence shows all of these. The
maintainer judges them in the change that switches the default.

The gates ask for demonstrated correctness on the evidence named, and for no unexplained regressions. They do
not claim that a subsystem is correct on every input.

1. **Same answers.** On well-formed code, both bindings answer as the reference does: the recorded conformance
   inputs, every file of the pinned corpora, and `scripts/core-baseline.mjs` on them.
   - Conformance means preserving correct behaviour, not reproducing the reference's defects.
   - A difference that corrects a TypeScript defect is allowed when the change shows it is a correction: the
     input, both answers and why the new one is right, with a test.
   - The comparison records the difference as expected, rather than hiding it.
2. **Unfinished code.** Against the facts of the intact files, damaged and half-typed code loses no more than the
   reference does, and the build gives no wrong answer the reference does not give.
3. **Lifecycle.** Loading, disposal, collection and environment teardown, in processes and in worker threads,
   pass on Linux, macOS and Windows (`packages/native/scripts/lifecycle-stress.mjs`). No thread outlives the
   addon.
4. **Platforms.** Each supported platform's package holds its own addon, and the editor suites pass with the
   native build from the packaged artifact on each operating system CI runs. Where no addon loads, WebAssembly
   answers.
5. **Failure.** A build that cannot load or that throws is reported, and another backend answers.
6. **Resources.** Latency per request and per edit, indexing time and retained memory are measured against the
   TypeScript path on the pinned corpora. A regression is accepted only with a stated reason.
7. **Robustness.** The scheduled fuzzing of the subsystem's targets is clean, and every finding is a regression
   test.

Gate evidence must be reproducible from the repository: scripts and pinned inputs in it, not only results in a
maintainer's checkpoint.

## After the gates

- The Rust engine is authoritative for the subsystem. Its recorded conformance inputs become regression tests,
  no longer a comparison with TypeScript.
- Removing the subsystem's TypeScript implementation is a separate change, proposed with evidence once native
  and WebAssembly builds cover every supported host.

## Consequences

- **Avoiding duplicate implementations.**
  - A subsystem moves together with the consumers of its representation, so that no stage is computed in both
    languages for longer than its migration takes.
  - While a subsystem migrates, new behaviour in it lands in Rust, or in both with differential tests covering
    it, never in TypeScript alone.
- **WebAssembly must meet the gates on its own** before it replaces TypeScript as the fallback.
  [Decision 8](0008-rust-workspace.md) measured it slower than TypeScript for batched indexing.
- **Which parts of `packages/core` are computation** and which are host integration is decided per subsystem,
  as each is proposed.
- **Not decided:**
  - the order of subsystems after Apex facts and open documents;
  - whether VS Code for the web is a supported target;
  - per-platform publishing ([decision 8](0008-rust-workspace.md#packaging-still-open)).
