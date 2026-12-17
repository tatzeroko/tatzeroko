# Plan: Rust intelligence engine

## Overview

Grow `tatzeroko-core` from position-free declarations and an initial workspace
index into a semantically useful Apex engine. Add expression HIR and
conservative type/overload queries, dependency-aware invalidation, and measured
memory/performance improvements. TypeScript remains the production
reference/default; bindings and routing do not change during this work.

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
- [ ] Complete expression coverage for construction, casts,
  assignments and malformed/incomplete constructs; preserve separate positions.
- [ ] Extend type propagation to full generic substitution, source/platform
  conversions, and metadata-backed Salesforce types.
- [ ] Add TypeScript-recorded differential cases for equivalent inference and
  reference queries.

### Phase 7: Semantic resolution
- [ ] Add visibility/access-aware member queries and complete hierarchy queries
  (descendants, subtype certainty and override families).
- [ ] Resolve overloads by arity and known argument types, retaining candidates
  where conversions or platform types make the answer uncertain.
- [ ] Resolve generic and array/list type forms conservatively, including
  substitution only where the source establishes it.

### Phase 8: Dependency-aware incremental queries
- [ ] Track typed dependencies (type, member signature, hierarchy, local/body)
  rather than invalidating every lexical name match.
- [ ] Add dependency-specific update/removal/layout tests and compare each edit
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
- [ ] Resolve explicit receiver members and selected overload targets to their
  declaration locations; keep ambiguous answers empty.
- [ ] Compose definition, hover, references, completion and signature help
  from shared semantic resolution and source-position indexes.
- [ ] Differentially compare query results and malformed/incomplete edits with
  TypeScript fixtures before any production routing change.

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
