# Rust migration roadmap

This is the finite migration backlog for the Rust-authoritative Salesforce
intelligence engine. It follows [Decision 9](../../decisions/0009-rust-first-engine.md)
and the inventory in [rust-migration-readiness.md](migration-readiness.md).
The roadmap does not promote a backend, delete legacy implementations, merge,
or release without explicit approval.

## Mandatory migration batches

### M1 — Shared compute runtime and lifecycle ownership

**Tasks**

- Add an explicit per-environment native compute runtime with one bounded,
  joined worker pool and active-operation draining.
- Make facts extraction and semantic indexing use runtime-owned execution.
- Add explicit semantic workspace disposal and stable post-disposal errors.
- Give the language-server service ownership of runtime instances and await
  queue/native shutdown in LSP shutdown.
- Preserve a serial, explicit lifecycle contract for WASM.
- Add concurrency, shutdown-race, child-isolation, worker-teardown and
  native/WASM lifecycle tests.

**Dependencies:** none beyond the existing native/WASM bindings.

**Acceptance:** no semantic path used by the production native binding enters a
  process-global pool; active operations drain before pool destruction; all
  native worker threads are joined; repeated disposal is harmless; service
  shutdown awaits disposal; native and WASM conformance/lifecycle suites pass.

**Blockers:** unsafe or untestable Node environment teardown; a core parallel
  path that cannot be executed under the supplied runtime.

### M2 — Semantic correctness and feature parity

**Tasks**

- Close Rust gaps in Apex completion, hover, references and signature help.
- Match malformed/incomplete source behavior and UTF-16 positions.
- Match SOQL resolution and metadata diagnostics where Rust is authoritative.
- Record and compare behavior against TypeScript and WASM on fixed corpora.
- Define intentional unsupported answers and preserve TypeScript ownership for
  LWC and non-Apex features.

**Dependencies:** M1 lifecycle guarantees; existing differential harness.

**Acceptance:** decision-9 conformance and differential gates pass for the
  covered Apex feature set, including damaged/unfinished source, with no
  unexplained correctness regressions.

**Blockers:** an answer whose ownership cannot be assigned to Rust or an
  intentional TypeScript host/index responsibility.

### M3 — Consumer migration and duplicate-work elimination

**Tasks**

- Migrate every remaining Apex semantic consumer from `ApexIndex`,
  `FileResolver`, `soqlAt`, position syntax and TypeScript signature logic to
  Rust projections or explicit host adapters.
- Keep TypeScript typings rendering/publication, workspace discovery, file
  access, scheduling, LWC, named metadata, links, schema projections and
  Salesforce coexistence.
- Remove duplicate Apex semantic computation only after all consumers use the
  replacement.
- Keep fallback/reference implementations until the promotion gate.

**Dependencies:** M2 parity; M1 runtime reliability.

**Acceptance:** a consumer inventory has no unclassified legacy Apex semantic
  caller; Rust supplies every migrated answer; intentional TypeScript host
  responsibilities remain; fallback behavior is tested.

**Blockers:** missing Rust projection or a consumer that still requires richer
  TypeScript-only semantics.

### M4 — Migration-blocking regressions only

**Tasks**

- Continue the existing benchmark and memory matrix as regression detection.
- Instrument typing publication, dependency preparation and large-workspace
  retained memory only where a measured regression blocks M2/M3/M5.
- Fix only concrete gates; defer speculative SIMD, arenas, storage redesigns,
  PGO, adaptive scheduling, compiler tuning and marginal experiments.

**Dependencies:** M2 and the migrated M3 consumers.

**Acceptance:** defined production latency, memory and responsiveness gates
  pass on supported corpora; no requirement exists to beat TypeScript in every
  benchmark.

**Blockers:** a regression with no reproducible workload or no production gate
  it violates.

### M5 — Production readiness and default-promotion proposal

**Tasks**

- Run conformance, differential, malformed-source, lifecycle, resource,
  failure/fallback, platform, fuzz and packaged-editor suites.
- Verify workspace isolation, addon unload safety, GC cleanup and bounded
  shutdown.
- Review observability, error reporting, configuration and Salesforce
  extension coexistence.
- Prepare a written proposal for Rust default-backend promotion; do not promote
  it in this roadmap.

**Dependencies:** M1–M4.

**Acceptance:** every decision-9 reliability gate is green, known gaps are
  explicitly intentional, and the promotion proposal has rollback evidence.

**Blockers:** any gate failure, unresolved fallback behavior or platform
  lifecycle risk.

### M6 — Obsolete implementation removal and v0.4.0 preparation

**Tasks**

- After explicit promotion approval, remove only obsolete TypeScript semantic
  implementations in a separate change.
- Retain TypeScript host integration and intentional indexes.
- Update documentation, package boundaries, tests and migration notes.
- Prepare, but do not publish, the v0.4.0 release artifacts until separately
  approved.

**Dependencies:** explicit M5 promotion approval and a completed consumer
  inventory.

**Acceptance:** no deleted implementation has a remaining consumer; all
  supported features retain tested behavior; v0.4.0 packaging and rollback
  checks pass.

**Blockers:** any unclassified consumer or a required fallback path.

## Optional future enhancements

SIMD, arenas, storage/layout redesigns, PGO, adaptive scheduling, compiler
tuning and benchmark-specific optimizations are explicitly deferred. They may
be reopened only when a reproducible production gate requires them after the
migration is consolidated.
