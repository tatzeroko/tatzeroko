# Semantic lowering task list

- [x] Declaration item and separate position-table model.
- [x] Declaration lowering from facts/tree, with tests for whitespace and
  declaration movement.
- [x] Identity edit fixtures: overload insertion/removal/reordering and renames.
- [x] Incomplete declaration recovery fixtures.
- [x] Method/constructor lexical body HIR lowering with separate positions.
- [x] Body stability and changed-body tests across edit cases.
- [x] TypeScript-recorded declaration conformance fixtures and divergence
  classification (case normalization is intentional; body HIR has no TypeScript
  counterpart yet).
- [x] Reproducible lower benchmark and recorded measurement.
- [x] Check core Rust tests, formatting, Clippy, TypeScript-recorded
  declaration comparison, and unchanged
  routing before the milestone report.

## Follow-up scope (not yet implemented)

- [x] Define workspace layout with project and package-unit dependency specs.
- [x] Add normalized name/type interning and file/simple-name indexes.
- [x] Implement type resolution, lexical inner scope and project visibility.
- [x] Add per-file replacement/removal, signature early cutoff and conservative
  dependent-body invalidation.
- [x] Prove incremental index equals fresh rebuild after edits and layout changes.
- [ ] Extend body lowering to accessors, initializers and triggers.
- [ ] Replace lexical-token HIR with structured scope/name-question operations.
- [ ] Add TypeScript resolution/visibility differential fixtures.
- [x] Benchmark representative workspace indexing and updates.
- [ ] Measure retained memory.
- [x] Keep native/WASM bindings and production routing unchanged.
