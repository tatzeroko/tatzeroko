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
- [ ] Add position-independent declaration items and keyed source positions.
- [ ] Lower type hierarchy, member signatures, modifiers and type references.
- [ ] Cover whitespace, movement, rename, overload insert/remove/reorder and
  incomplete declarations with deterministic unit fixtures.

### Phase 2: Body representation
- [x] Lower method and constructor bodies into a position-free lexical token
  representation (first incremental slice; not yet semantic body operations).
- [x] Keep body-token positions in a separate position table.
- [x] Verify body equality under whitespace and movement edits and compare
  changed bodies after isolated edits.
- [ ] Extend coverage to accessors, initializers, trigger bodies and semantic
  body operations/questions.

### Phase 3: Differential and incremental evidence
- [ ] Add recorded TypeScript fact/lowering fixtures and explicit expected
  divergences for incomplete syntax.
- [ ] Add fresh-recompute equivalence tests across edit sequences, including
  all requested identity cases.
- [ ] Add reproducible benchmark(s) for full lowering and edit/re-lowering,
  reporting fixture size and runtime environment; do not claim a speedup absent
  a comparable baseline.

### Checkpoint: reusable semantic input
- [ ] Rust tests and lint/format checks pass.
- [ ] Fixtures prove semantic-position separation and edit behavior.
- [ ] Benchmark command and inputs are in-repository.
- [ ] Production routing and current integration gates are unchanged.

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
