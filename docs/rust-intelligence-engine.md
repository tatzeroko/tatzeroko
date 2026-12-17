# Rust intelligence engine roadmap

Status: in progress on `feat/rust-intelligence-engine`. Declaration lowering,
an initial position-free body representation, and a workspace index with
type-name resolution and conservative body invalidation are implemented.
TypeScript remains the production default until each subsystem meets decision
9's reliability gates.

## Architecture

`tatzeroko-core` owns computation over source and Salesforce metadata. Its
semantic layer will lower the existing syntax tree and facts into position-free
declarations and body representations, build project-aware indexes, and answer
editor questions. Source positions are maintained separately for mapping
answers back to text. The Node-API and WebAssembly crates remain conversion-only
bindings; TypeScript retains file access, scheduling, LSP/editor integration,
Salesforce authentication and configuration.

The TypeScript semantic implementation remains the behavioral reference during
migration. Differences must be classified as corrections or regressions and
covered by tests. No subsystem becomes automatic native/WASM default until it
passes decision 9's correctness, damaged-input, lifecycle, platform, failure,
resource and robustness gates.

## Ordered milestones

1. **Semantic foundation (done):** define position-free identities for types
   and members; keep offsets out of their equality and hashing; test identity
   stability and document what edits change identity.
2. **Declaration and initial body lowering (in progress):** derive declaration
   signatures from Rust facts and a lexical body HIR from the tolerant syntax
   tree, with position tables kept separate. Body coverage includes methods,
   constructors, accessors, initializers and triggers with complete blocks;
   lexical scopes, parameter/local bindings and name questions are recorded.
   Declaration output is checked against TypeScript-recorded facts fixtures.
3. **Workspace model and indexes (initial slice done):** the Rust workspace
   index models project/unit ownership and dependencies, interns names and type
   identities, and supports deterministic per-file replacement/removal.
4. **Resolution and visibility (initial source slice done):** simple and
   qualified type lookup returns only the best-ranked candidates, preserves
   equal-rank ambiguity, and applies lexical inner-type, package dependency,
   namespace and global/`@NamespaceAccessible` rules. Source ancestor lookup,
   inherited member lookup with overload shadowing, and local/member/type body
   name categories are implemented as initial queries; access checks, receiver
   inference, generic substitution and platform declarations remain future work.
5. **Incremental engine (initial conservative slice done):** semantic changes
   invalidate changed bodies and bodies mentioning changed declaration names;
   position-only edits update source mappings without rebuilding indexes.
   Layout changes invalidate all body answers. Revisit custom invalidation
   versus Salsa only with repository-reproducible evidence and an explicit
   decision.
6. **Editor queries:** migrate definitions, references, hover, completion,
   signature help and scope questions as cohesive query groups.
7. **Salesforce and cross-language semantics:** add metadata-backed types,
   SObjects, LWC and SOQL relationships without crossing undeclared project
   boundaries.
8. **Bindings and adoption gates:** expose coarse operations through both
   bindings, prove conformance and resource behavior on pinned corpora, then
   propose any default-routing change separately.

## Initial milestone acceptance

- Stable keys contain semantic ownership/name components, never source offsets.
- A move-only edit preserves keys; renames, owner/file moves and same-name
  ordinal changes are documented identity changes.
- Rust unit tests and workspace checks pass.
- No TypeScript production routing or native default changes.

## Declaration/body lowering evidence

- `semantic::lower_declarations` produces position-free types and members;
  `DeclarationPositions` stores UTF-16 declaration-name offsets separately.
- `semantic::lower_bodies` produces non-trivia tokens, lexical scopes,
  parameters/local declarations, and ordered name questions for executable
  bodies with complete blocks; `BodyPositions` stores corresponding UTF-16
  offsets separately. This is initial lexical/source resolution, not complete
  Apex name or type resolution.
- `changed_bodies` compares fresh body maps and returns added, removed or
  changed keys in deterministic order. It is the comparison primitive for
  future caching, not a workspace invalidation engine.
- Tests cover whitespace and declaration movement, overload insertion,
  removal and reordering, type/member renames, body edits, and incomplete
  declarations/bodies. TypeScript conformance fixtures remain the declaration
  reference.
- Reproduce the microbenchmark with
  `cargo bench -p tatzeroko-core --bench semantic -- --sample-size 10 --measurement-time 1 --warm-up-time 1`.
  On the pinned 1.100.1 toolchain and Apple Silicon host, the 300-byte,
  11-line `ContactController.cls` fixture measured declaration lowering from
  pre-extracted facts at about 395 ns and facts/tree plus body lowering at
  about 2.89 µs (10-sample Criterion run). An earlier same-session run of the
  body benchmark was about 3.52 µs before reusing one parse tree for facts and
  body extraction; Criterion reported an 18.3% improvement (`p < 0.05`).
  These are microbenchmark results on one small fixture, not corpus or
  end-to-end claims. `rust-objcopy` emitted a missing-`libLLVM.dylib` warning
  while stripping debug info, but the benchmark completed.

## Evidence and open decisions

Experiment E found position-free `TypeKey(file, qualified name path)` and
`MemberKey(type, kind, name, ordinal)` useful for limiting invalidation after
text movement. It also found custom invalidation leaner/faster in its measured
workloads while Salsa provided more precise automatic dependencies. Neither
incremental strategy is selected here. See the 2026-12-11 Experiment E
checkpoint and decisions 8 and 9.

Still open: semantic identity treatment for overload insertion/reordering;
workspace/project key representation; metadata identity and precedence;
incremental framework choice; subsystem order after the foundation; and the
native/WASM adoption point for each subsystem.

## Workspace-index evidence and limits

- `semantic_db::WorkspaceIndex` consumes an explicit project/package layout;
  it does not read the workspace or resolve metadata/platform declarations.
- `resolve_type` is an initial source-type query. `ancestors` and
  `resolve_members` follow uniquely resolved source ancestors and retain
  nearest declarations by signature. `resolve_body_name` prefers visible
  locals, then source members, then source types. It does not infer explicit
  receiver types, apply access modifiers, substitute generics, or resolve
  built-in platform types. Equal-best type candidates remain ambiguous.
- Body dependencies are conservative lexical identifier mentions, not resolved
  references. A declaration-name change invalidates bodies mentioning that
  name, including formerly missing names; a layout change invalidates every
  indexed body.
- `estimated_owned_capacity_breakdown` estimates retained capacity for body
  HIR, interned names, semantic identities, indexes and source positions.
  Syntax trees are temporary during lowering, source text stays with the host,
  and the index currently retains no query-result caches. It excludes allocator
  metadata, hash-table control bytes and process/runtime memory; it is not RSS.
- Reproduce synthetic workspace measurements with
  `cargo bench -p tatzeroko-core --bench workspace -- --sample-size 10 --measurement-time 1 --warm-up-time 1`.
  The 500-file synthetic workload measured build at about 2.24 ms, a
  comment-only update at 2.43 µs, and a body-token edit at 3.75 µs on the pinned
  1.100.1 Apple Silicon host. These are single-session synthetic-workload
  measurements, not corpus or end-to-end claims. `rust-objcopy` reported the
  missing `libLLVM.dylib` while stripping debug info; the benchmark completed.
- The corpus harness is reproducible with
  `TATZEROKO_CORPORA=.corpora TATZEROKO_CORPUS=NPSP cargo bench -p tatzeroko-core --bench workspace_corpus -- --sample-size 10 --measurement-time 1 --warm-up-time 1`
  (or set `TATZEROKO_CORPORA` to the parent directory of the selected corpus).
  One run on the same host indexed 1,070 Apex files, 1,793 types and 12,869
  bodies. After compacting body spellings, the estimate is 83.93 MiB:
  body HIR 37.26 MiB, interned names 2.56 MiB, semantic identities 19.22 MiB,
  indexes 7.66 MiB, positions 17.21 MiB, syntax trees 0, cached results 0.
  Before compaction the same breakdown estimated 133.30 MiB, with body HIR
  alone at 86.62 MiB. Packing unique body spellings and replacing repeated
  token/name strings with body-local IDs reduced the estimate by 49.37 MiB
  (37%). On macOS, `heap` reported process-wide live malloc deltas of
  166,527,328 bytes before compaction and 97,969,296 bytes after; `ps` RSS
  deltas were 175,128,576 and 106,610,688 bytes. These are process-wide
  before/after-index deltas while the harness retains the loaded corpus texts,
  not index-only allocator totals or peak RSS. The apparent ~14–16 MiB gap
  above the logical capacity estimate includes hash-table allocator overhead
  and benchmark/runtime allocations; allocator and RSS deltas are not
  attributable byte-for-byte to index subsystems.

  The compact representation measured 269.58 ms to build versus 266.21 ms
  before compaction in adjacent same-host Criterion runs (about 1.3% slower,
  within observed run variability); an allocation-conscious lookup adjustment
  brought the result back into the prior run's observed range.
  The same run measured 607.69 µs for queries across indexed top-level types,
  10.23 µs for an isolated position edit, 30.40 µs for an isolated body edit,
  10.95 µs for a declaration rename, 567.81 µs for a widely referenced
  declaration change, 22.70 ms to build and remove a file, and 6.112 ms for
  200 alternating body edits. A sample declaration change invalidated 1,086
  bodies; removing a sample file invalidated 558. These are one-session
  measurements, not before/after comparisons, and the retained-capacity
  estimate is not directly comparable to Experiment E's retained-memory
  measurements. `rust-objcopy` again reported its missing `libLLVM.dylib`;
  the benchmark completed.
