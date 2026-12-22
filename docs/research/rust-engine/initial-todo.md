# Rust intelligence engine task list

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
- [x] Extend body lowering to accessors, initializers and triggers.
- [x] Replace lexical-token HIR with structured scope/name-question operations.
- [x] Add TypeScript-recorded resolution/visibility differential fixtures.
- [x] Benchmark representative workspace indexing and updates.
- [x] Record a logical retained-capacity estimate and corpus workload timing.
- [x] Keep native/WASM bindings and production routing unchanged.

## Active implementation sequence

- [x] **Editor call intelligence (first slice):** declared constructor and
  source method candidates/signature help through core, Node, WASM and native
  conformance tests. Typed preferred overload and field-initializer support
  remain open.
- [x] **Editor queries:** compose
  source hover and completion from shared accessible member resolution.
- [ ] **Source semantics:** complete expression-child typing, Apex conversions,
  constructor access/argument checks, hierarchy/override queries, full
  static-context and lexical-scope edge cases, and collection type forms.
- [ ] **Metadata fidelity:** metadata project/namespace precedence, describe
  relationships and fields, snapshot/provenance, polymorphic paths and
  host-fed standard describe facts; retain unknown for unsupported facts.
- [ ] **SOQL/editor composition:** complete bind typing, field/object/relationship
  completion, SOQL hover/definition and differential checks through both
  bindings.
- [x] **Incrementality:** typed dependencies for body, member-signature,
  type/hierarchy and metadata changes; prove update/removal/layout results
  equal fresh workspaces. Query caches remain deferred until measured.
- [ ] **Evidence:** broaden differential workloads to every implemented query
  and damaged edit sequences; compare TypeScript/Rust index, query and edit
  latency, invalidation, retained capacity, RSS and peak memory on pinned
  corpora and identical hosts.
- [ ] **Adoption gates:** preserve production routing while running native/WASM
  lifecycle, failure, platform, corpus and editor coexistence gates; propose
  routing separately only after decision 9 is satisfied.
- [x] Inventory TypeScript semantic capabilities against Rust, classify each
  as implemented/partial/missing/deferred, and use the matrix to order batches
  (`docs/rust-semantic-parity.md`).
- [x] Add an attributable memory report for retained syntax, HIR, names,
  semantic identities, indexes, source positions and caches; identify
  non-retained syntax trees and caller-owned query results explicitly.
- [x] Measure process RSS and allocator-visible usage separately from logical
  capacities on the NPSP steady indexed state; transient peak load measurement
  remains a follow-up.
- [x] Compact repeated body token/name spellings into body-local symbol IDs;
  verify memory and indexing-time impact on NPSP.
- [x] Add nested expression and statement/control-flow HIR, preserving
  compact body-local symbol IDs and separate UTF-16 positions.
- [x] Add conservative literal, local, operator, inherited source-member,
  overload and selected collection/platform call type inference.
- [x] Add bounded generic List/Set and Map index-expression inference.
- [x] Add explicit instance receiver fields/methods, exact known overload
  selection, chained receiver navigation and receiver-aware references.
- [x] Apply conservative source member visibility for same top-level type,
  package-local `public`, indexed-subclass `protected`, and `global`.
- [x] Add platform collection return propagation for List, Set, Map, nested
  type arguments and key/value access; preserve the distinct Set.remove result.
- [x] Resolve simple static type receivers and enforce static/instance member
  selection with local-shadowing precedence.
- [x] Infer unique simple source types from `new Type()` expressions and expose
  that result through both native and WASM semantic workspaces.
- [x] Preserve the explicit type of simple casts and test both native and WASM.
- [x] Extend source target resolution to nested dotted static receivers and
  constructed type names.
- [ ] Resolve constructor overload candidates for signature help; construction
  definition follows TypeScript to the type declaration. Qualified source
  construction now preserves nested type names for expression inference.
- [ ] Apply supported source visibility, static-context and lexical-shadowing
  rules to queries and completion candidates.
- [x] Add an evidence-backed platform return catalog for common String,
  Date/Datetime, numeric, JSON/System, Blob and Id calls, alongside existing
  List/Set/Map generic return propagation; no custom generic Apex classes.
- [x] Accept explicit host-fed SObject/field/relationship metadata and resolve
  supported Apex field chains and metadata field definitions through Node/WASM.
- [x] Resolve parsed SOQL field paths, child relationships, definitions and
  hover through the shared workspace metadata index on Node and WASM.
- [ ] Match TypeScript metadata precedence, package/namespace visibility,
  describes and schema-snapshot provenance; complete standard-object facts.
- [x] Establish pinned-corpus source-definition comparison for sampled member
  accesses across NPSP, NebulaLogger, fflib and Apex Recipes; document its
  initial parity counts and known non-equivalences.
- [x] Include shortened member-name edit/query/restore sequences in each corpus
  comparison; all 144 sampled partial-name queries remain unanswered by both.
- [x] Extend deterministic comparisons to metadata/SOQL hover/definition,
  metadata-backed completion, references and signature help; compare source and
  metadata edits with fresh Rust workspaces.
- [x] Add shared source-member completion and source-symbol hover with native
  and WASM-compatible API surfaces and inherited/access-aware regression tests.
- [x] Extend corpus comparisons to those operations and broader realistic
  incomplete-edit sequences.
- [ ] Compose hover, definition, completion, references and signature-help
  outputs over shared resolution; expose identical coarse APIs in Node/WASM.
- [ ] Track typed dependencies and prove query equivalence after updates and
  removals against fresh builds.
- [x] Classify the remaining source-definition gap by evidence-backed platform,
  nested-type/enum/static, receiver-inference and source-inheritance causes;
  the refreshed report records category totals without treating
  TypeScript-only platform answers as automatically correct.
- [x] Differentially compare Rust and TypeScript query results; benchmark
  equivalent queries, updates and retained memory on pinned corpora.
- [x] Add Rust-owned definition/reference queries for locals, parameters, and
  unique unqualified source names; expose both through Node and WASM.
- [ ] Preserve Rust workspace, package integration and production routing gates.

### Next batch selected from the parity matrix

- [x] Propagate declared local argument types into call inference and filter
  overloads conservatively by exact/source-subtype/primitive/collection
  compatibility; preserve uncertain overload sets.
- [x] Differentially test source subtype selection, unknown arguments and
  numeric ambiguity against TypeScript; exercise the same queries through
  Node and WASM. Nested construction/cast argument inference remains open.
- [ ] Measure semantic query/update workloads against TypeScript on pinned
  Apex fixtures before expanding the corpus benchmark workload.
