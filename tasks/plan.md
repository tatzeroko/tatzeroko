# Plan: Rust intelligence engine

## Overview

Grow `tatzeroko-core` from position-free declarations and an initial workspace
index into a representative Apex semantic query pipeline. TypeScript remains
the production reference/default; bindings expose experimental coarse queries
and production routing does not change.

## Architecture decisions

- Lower from the existing Rust syntax tree and facts; do not introduce a new
  parser or dependency.
- Identity equality and semantic representation equality exclude positions.
- Store positions in a separate table keyed by semantic identities.
- Treat malformed/incomplete source conservatively: retain declarations the
  parser can establish and never invent missing declarations.
- Begin with fresh lowering and comparison. Implement invalidation only after
  observable keys and values are covered by edit tests.
- Do not choose Salsa or a custom incremental framework in this phase.
- Preserve certainty: unresolved, ambiguous, platform-dependent or unsupported
  cases return unknown rather than guessed declarations or types.
- Keep equivalent TypeScript measurements separate from Rust-only behavior;
  compare only workloads with the same corpus, inputs and query semantics.
- Report logical owned capacity by subsystem separately from allocator usage,
  resident memory and transient parse/build peaks.

## Ordered tasks

### Phase 1: Declaration lowering
- [x] Add position-independent declaration items and keyed source positions.
- [x] Lower type hierarchy, member signatures, modifiers and type references.
- [x] Cover whitespace, movement, rename, overload insert/remove/reorder and
  incomplete declarations with deterministic unit fixtures.

### Phase 2: Body representation
- [x] Lower method and constructor bodies into a position-free lexical token
  representation (first incremental slice; not yet semantic body operations).
- [x] Keep body-token positions in a separate position table.
- [x] Verify body equality under whitespace and movement edits and compare
  changed bodies after isolated edits.
- [x] Extend coverage to accessors, initializers, trigger bodies and semantic
  body operations/questions.

### Phase 3: Workspace semantic database
- [x] Define explicit project/unit layout inputs, normalized file ownership and
  dependency visibility.
- [x] Intern normalized names and declaration identities for the database
  lifetime; build file and simple-name indexes over lowered declarations.
- [x] Implement unique/ambiguous type lookup with lexical inner-type and
  project/unit visibility rules.
- [x] Replace/remove files incrementally; preserve unchanged identities and
  report affected bodies conservatively, including failed name lookups.
- [x] Compare incremental replacement to a fresh workspace build in fixtures.

### Phase 4: Body and workspace semantic completion
- [x] Extend body representations to accessors, initializers and triggers, then
  structured scopes/name questions.
- [x] Add TypeScript-recorded differential cases for resolution and visibility.
- [x] Benchmark indexing and representative file updates, removals and
  sustained sessions; report time and estimated retained capacity.

### Phase 5: Measure retained and transient memory
- [x] Break down owned capacity into syntax trees, body HIR, interned names,
  semantic identities, indexes, source positions and cached results.
- [x] Measure retained allocator usage and process RSS on NPSP; report source
  text and steady indexed state separately. Peak load-state measurement remains
  open.
- [x] Find duplicated storage and quantify the largest candidate before
  changing representation: repeated token/name spellings.
- [x] Pack body spellings and use body-local IDs; measure the capacity and
  indexing-time change on NPSP.

### Phase 6: Expression HIR and conservative typing
- [x] Lower nested expression nodes and statement/control-flow nodes from the
  tolerant tree with separate UTF-16 ranges and compact parent IDs.
- [x] Preserve declared local/parameter type spellings in body-local symbols.
- [x] Infer literal, local, arithmetic, comparison, assignment, ternary,
  inherited-source-member, exact-argument overload, selected collection and
  selected platform-string call types; return unknown for ambiguity.
- [x] Infer the type of a simple `new SourceType()` expression when the source
  type resolves uniquely; constructor selection/access validation remains open.
- [x] Infer simple explicit cast target types while preserving source spelling.
- [ ] Complete expression coverage for assignments and malformed/incomplete
  constructs; preserve separate positions.
- [x] Extend type propagation for supported platform collection methods,
  including list/set/map return distinctions and nested map/list element types.
- [ ] Extend type propagation for established Apex conversions and
  metadata-backed Salesforce types. Do not assume user-defined generic classes.
- [ ] Add TypeScript-recorded differential cases for equivalent inference and
  reference queries.

### Phase 7: Semantic resolution
- [ ] Add visibility/access-aware member queries and complete hierarchy queries
  (descendants, subtype certainty and override families).
- [x] Resolve overloads by arity, exact matches, known source-subtype
  compatibility, and primitive/collection categories; retain maybe-compatible
  overloads when evidence cannot distinguish them.
- [ ] Complete Apex conversion and platform-type compatibility from TypeScript
  and authoritative fixtures; preserve uncertainty for unproven cases.
- [ ] Resolve collection and array/list type forms conservatively, including
  substitutions established by supported Apex declarations.

### Phase 8: Dependency-aware incremental queries
- [x] Track typed dependencies (type and member identities, metadata
  identities, and unresolved/ambiguous names) rather than invalidating every
  lexical name match.
- [x] Add dependency-specific update/removal/layout tests and compare each edit
  result with a fresh index/query.
- [ ] Cache only measured repeated results; version and invalidate caches on
  declaration and layout changes.

### Phase 9: Comparable benchmarks and review
- [ ] Extend corpus workloads to inference/member/overload queries, updates,
  removals and sustained edits; report distributions and invalidation counts.
- [ ] Measure equivalent TypeScript workspace/index and query workloads on the
  same pinned corpus and host; state non-equivalent phases explicitly.
- [ ] Re-measure memory and latency after each retained representation change.

### Phase 10: Rust-owned editor query pipeline
- [x] Add a conservative definition query for body locals, parameters, and
  unique unqualified source members, exposed through Node and WASM.
- [x] Add references for those same supported names, preserving local
  shadowing and optional declaration inclusion.
- [x] Resolve explicit instance receiver fields/methods and exact known
  overload targets through chained expressions; keep ambiguous answers empty.
- [x] Extend overload target selection to source-subtype compatibility and
  conservative maybe-compatible overload sets.
- [x] Resolve simple static type receivers to static source method declarations,
  respecting local shadowing and rejecting instance methods through a type.
- [x] Resolve nested dotted static receivers and constructed source types to
  declarations, matching TypeScript's type-target behavior for `new`.
- [x] Resolve qualified type references in declaration signatures through the
  shared Rust resolver, with UTF-16 source positions and native/WASM coverage.
- [x] Present accessible declared constructor and source method overloads for
  signature help through both bindings, with active-parameter fallback.
- [x] Select preferred signature by argument compatibility and cover
  field-initializer calls.
- [ ] Cover malformed declaration and call edits without fabricating signatures.
- [ ] Compose definition, hover, references, completion and signature help
  from shared semantic resolution and source-position indexes.
- [ ] Differentially compare query results and malformed/incomplete edits with
  TypeScript fixtures before any production routing change.

### Phase 11: Metadata editor-query slice
- [x] Expose conservative metadata-backed SOQL object and field completion
  through the shared Rust core and both bindings.
- [x] Compare completion, references, SOQL hover/definition and signature help
  against deterministic TypeScript fixtures.
- [x] Compare source and metadata updates with fresh Rust workspaces.
- [x] Carry explicit describe child relationships, provenance and invalidation
  dependencies through native and WASM metadata contracts.
- [x] Resolve child-relationship subquery field completion through the same
  metadata relationship and field resolver.
- [ ] Add corpus sampling and typed dependency edges for the adopted query
  consumers.

### Phase 12: Shared source member queries
- [x] Add inherited/access-aware source-member completion to the shared Rust
  resolver and both bindings.
- [x] Add source-symbol hover from the same resolved member/type identities.
- [x] Classify the differential artifact's unresolved answers into measurable
  prioritisation groups without weakening unsupported-answer policy.
- [ ] Implement typed dependency edges and precise invalidation for resolved
  receiver/type dependencies.

### Phase 13: Experimental end-to-end language-server integration
- [x] Define an explicitly selected Rust intelligence backend at the workspace
  service seam; TypeScript remains the default and no routing changes occur
  when it is absent.
- [x] Feed the selected Rust backend host-owned project layout, source edits,
  metadata snapshots and open-document changes through one coarse workspace
  adapter.
- [x] Route supported definition, references, hover, completion and signature
  help requests through Rust, returning explicit unsupported outcomes instead
  of silently asking TypeScript for parity answers.
- [x] Preserve TypeScript declarations, LWC/metadata responsibilities and
  existing fallback behavior; expose backend selection, unsupported requests,
  fallback and failure state in service status/logging.
- [x] Measure duplicate core/Rust indexing, semantic query time, retained
  memory and native/WASM binding overhead on representative editor sessions.
- [x] Cover native/WASM initialization, cross-package resolution, malformed
  edits, workspace changes and sustained editing through language-server
  integration tests.
- [x] Reuse Rust facts across initial batches and declaration-changing edits;
  preserve fresh-vs-incremental and stale-overlay equivalence at the host seam.

### Checkpoint: experimental Rust language-server slice
- [x] TypeScript default behavior and production routing are unchanged.
- [x] Explicit native/WASM sessions answer supported requests through Rust.
- [x] Unsupported Rust queries are observable and are not counted as parity
  answers from TypeScript.
- [ ] Focused integration, native/WASM, malformed-edit and sustained-edit
  measurements are recorded.

### Phase 14: Integrated architecture and performance evidence
- [x] Add phase-level service instrumentation for scan, source loading,
  TypeScript indexing, Rust indexing, metadata, requests and lifecycle events.
- [x] Add a reproducible language-server benchmark over the real workspace
  service for TypeScript, native Rust and WASM, using pinned public corpora.
- [x] Measure cold startup, indexing phases, warm requests, sustained typing,
  large-file edits, cross-package changes, metadata updates, document lifecycle,
  process RSS, peak RSS and Rust-retained capacity.
- [x] Record fallback frequency, unsupported requests, host/binding
  serialization overhead and duplicate indexing, separating Rust-authored
  answers from TypeScript fallback answers.
- [x] Profile and avoid full deferred dependency construction on position-only
  and first semantic edits without moving it into startup; retain
  fresh/incremental invalidation coverage. Conservative reverse-edge
  over-invalidation and retained-capacity refinement remain open.
- [ ] Use the measurements to identify redundant TypeScript structures and
  remove only duplication covered by correctness and fallback gates.

### Phase 15: Workflow-driven semantic completeness
- [ ] Prioritize parity gaps observed in integrated editor workloads, starting
  with source access/static rules, metadata/SOQL precedence and overloads.
- [ ] Add malformed-edit, fresh-rebuild equivalence and native/WASM conformance
  coverage for every newly supported operation.
- [ ] Reassess the thin-host boundary only after the measured subsystem gates
  pass; keep production routing unchanged until then.

See [`docs/rust-semantic-parity.md`](../docs/rust-semantic-parity.md) for the
capability-by-capability matrix, evidence, and selected implementation order.
See [`docs/rust-intelligence-engine-remaining-work.md`](../docs/rust-intelligence-engine-remaining-work.md)
for the consolidated completion inventory and acceptance criteria.

## Extended implementation round: representative semantic queries

Prioritize behavior already established by `packages/core/src/semantic/`,
`packages/core/src/index/infer.ts`, TypeScript regression fixtures, and the
pinned Apex corpora (`apex-recipes`, `fflib-apex-common`, `NebulaLogger`, and
NPSP). Keep unsupported/platform-dependent results unknown. Introduce no new
production routing or workspace file access in Rust.

1. **Shared source member resolution:** model explicit receiver members and
   selected call targets, including chained calls, fields, inherited members,
   constructors, overload ambiguity, local shadowing and static/instance
   context. Apply access rules only where Apex and existing fixtures establish
   them; cover completion candidates and navigation with the same resolver.
2. **Supported platform and collection signatures:** add a compact, reviewed
   platform signature table for evidenced receiver/member/arity forms; preserve
   `List<T>`, `Set<T>`, `Map<K,V>`, and array element types through supported
   methods, index access and chains. Use Rust regression fixtures recorded from
   TypeScript; do not add Java-like user-defined generics.
3. **Metadata and SOQL inputs:** define explicit host-supplied metadata facts
   for object/field/reference/child-relationship semantics, then answer
   supported SObject member and inline SOQL query questions from the Rust
   syntax/position model. Keep standard-object facts absent unless the host
   supplies them; leave `TYPEOF`, dynamic SOQL and unresolved relationships
   unknown unless evidence establishes an answer.
4. **Coarse editor queries:** compose shared resolution into source definition,
   hover, completion, references and signature-help outputs for implemented
   syntax and declaration kinds, exposed through both experimental bindings.
   Unsupported cases return empty/unknown rather than fabricate items.
5. **Incrementality and differential evidence:** add resolved dependency kinds
   only where query consumers can be invalidated precisely; compare incremental
   results to fresh builds. Record equivalent Rust/TypeScript query workloads
   and memory on the same pinned corpus/host, and report any phases that cannot
   be compared.

### Extended-round checkpoints
- [ ] Shared source-member path works end-to-end for explicit receivers,
  chained expressions, navigation and signature candidate selection.
- [ ] Platform collection, scope/static/access and constructor behavior have
  differential cases grounded in the TypeScript suite and Apex corpora.
- [x] Initial schema-backed SObject and SOQL field/relationship answers use
  explicit host-fed metadata facts through both bindings; uncertain query forms
  remain unanswered.
- [ ] Complete standard describe relationships, metadata project visibility,
  polymorphic relationship rules and full SOQL bind semantics.
- [x] Add a reproducible sampled source-definition differential harness on the
  four pinned Apex corpora and document initial coverage and answer categories.
- [x] Add a shortened-member editing sequence to the corpus harness and verify
  it does not invent a definition before restoring source.
- [ ] Extend the harness to metadata/SOQL/editor queries and incremental edit
  sequences; resolve classified divergences rather than masking them.
- [ ] Hover, definition, completion, references and signature-help use shared
  semantic results and work through native and WASM bindings.
- [ ] Typed invalidation and fresh-build equivalence are tested; equivalent
  Rust/TypeScript accuracy and performance evidence is recorded.

### Checkpoint: initial workspace index with name queries
- [x] Rust tests and lint/format checks pass.
- [x] Fixtures prove name lookup, ambiguity, visibility and incremental equals
  fresh.
- [x] Benchmark command and representative inputs are in-repository.
- [x] Production routing and current integration gates are unchanged.

### Checkpoint: expression typing and overload selection
- [ ] TypeScript-recorded behavior fixtures pass; unsupported cases stay unknown.
- [ ] Full Rust workspace tests, formatting, Clippy and corpus checks pass.
- [ ] Production routing and binding behavior remain unchanged.

## Risks

| Risk | Mitigation |
|---|---|
| Handwritten parser recovery differs from TypeScript on damaged source | Keep explicit fixtures, classify differences, prefer missing answers over guesses |
| Ordinal identities shift after overload edits | Test insertion, removal and reordering; record scope of the shift |
| Prototype behavior is mistaken for an adopted design | Re-derive types against current crate contracts; leave framework choice open |
| Performance claims are not comparable | Record workload and command; compare against fresh Rust or existing TS baseline only when equivalent |

## Open questions

- Which retained representations dominate allocator usage after a detailed
  breakdown, and whether compact arenas/IDs repay lookup and implementation
  costs on representative corpora.
- Which semantic result caches are worthwhile after query latency is measured.
- How much Apex conversion/assignability behavior can be established without
  Salesforce platform metadata; uncertain overloads must remain candidates.
