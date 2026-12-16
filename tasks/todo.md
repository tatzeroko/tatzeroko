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

- [ ] Add accessors, initializers and trigger bodies to body identity/lowering.
- [ ] Replace lexical-token body HIR with semantic operations and questions.
- [ ] Extend conformance fixtures to held-out corpus files and malformed edits.
- [ ] Add workspace-level cache/invalidation only after comparison evidence;
  keep the incremental framework decision open.
