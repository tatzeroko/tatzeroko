# Plan: Rust semantic lowering and identity behavior

## Overview

Build the first reusable semantic input in `tatzeroko-core`: position-free
declarations and body representations lowered from the tolerant syntax tree,
with source positions stored separately. Establish fresh-versus-edited
correctness fixtures and only then add incremental behavior. TypeScript remains
the production reference/default; this work does not alter bindings or routing.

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

### Checkpoint: workspace index with initial resolution
- [x] Rust tests and lint/format checks pass.
- [x] Fixtures prove name lookup, ambiguity, visibility and incremental equals
  fresh.
- [x] Benchmark command and representative inputs are in-repository.
- [x] Production routing and current integration gates are unchanged.

## Risks

| Risk | Mitigation |
|---|---|
| Handwritten parser recovery differs from TypeScript on damaged source | Keep explicit fixtures, classify differences, prefer missing answers over guesses |
| Ordinal identities shift after overload edits | Test insertion, removal and reordering; record scope of the shift |
| Prototype behavior is mistaken for an adopted design | Re-derive types against current crate contracts; leave framework choice open |
| Performance claims are not comparable | Record workload and command; compare against fresh Rust or existing TS baseline only when equivalent |

## Open questions

- Whether overload identity should remain ordinal or evolve to signature-based
  identity after measuring edits and language behavior.
- Whether normalized file keys should be owned here or supplied by workspace
  integration.
- Which semantic query group follows this lowering milestone.
