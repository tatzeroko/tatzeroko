# Rust intelligence engine: remaining-work inventory

**Status:** Active completion plan; Rust remains explicitly selected and
production routing is unchanged.

This inventory consolidates the accepted architecture decisions, the current
parity matrix, the integrated benchmark evidence and the unfinished roadmap
items. A task is complete only when its acceptance criteria and verification
evidence are recorded; an unsupported answer is not treated as a parity answer.

## 1. First-edit dependency construction

**Evidence:** Initial Rust indexing defers dependency construction. Profiling
found that `replace_file` constructed the full dependency graph before checking
whether an update was position-only. Structural dependency-key ordering removed
avoidable debug-string allocations. Position-only edits now skip graph work,
and the first declaration-changing edit builds a conservative name/metadata
reverse graph once before refining only affected bodies. The latest NPSP
integrated run measured startup at 597/731 ms native/WASM, position-only edits
at 2.1/5.0 ms, declaration-changing edits at 59.8/187.2 ms, and warm
sustained medians at 0.042/0.075 ms. This is down from the prior
approximately 3.2/5.7-second exact-graph spike without moving the work into
startup. Warm fact transfer is approximately 0.06 ms, so binding serialization
is not the dominant cost. The conservative graph increases retained capacity
after semantic refinement and may over-invalidate same-named bodies; exact
refinement and invalidation precision remain follow-up work.

**Work:**

- Profile semantic-change `ensure_dependencies` by phase: file/type indexes, visibility,
  hierarchy, body dependency extraction, reverse edges and allocations.
- Compare bounded eager batches, incremental population, parallel construction
  and lazy per-query/per-file construction.
- Preserve the fast initial declaration path; do not simply move the cost into
  startup.

**Acceptance criteria:**

- Position-only, semantic-change, warm-edit and startup phases are separately measured on all four
  corpora in native and WASM.
- The chosen design has fresh-vs-incremental equivalence and no unexplained
  invalidation changes.
- Conservative first-edit invalidation is measured against exact fresh
  answers; broad invalidation is acceptable only while it remains bounded and
  is explicitly reported.
- No sustained-edit regression, and the first edit has a documented latency
  budget or an explicit reason it cannot meet it.
- Retained capacity, peak RSS and lifecycle behavior are measured before and
  after.

## 2. Apex semantic completeness

**Current evidence:** Refreshed differential totals are 47,525 queries:
13,111 exact, 6,328 TypeScript-only, 14 differing, 95 TypeScript-ambiguous,
2 Rust-only and 27,980 both unresolved. Declaration-signature type references
now use the shared resolver. Heuristic root causes are 3,268
nested-type/enum/static, 2,844 platform/metadata, 229 receiver/scope and
1 inheritance.

**Work:**

- Add declaration-context positions and resolution for member references in
  signatures, initializers and malformed declarations; type references in
  declaration signatures are now covered.
- Complete access/static context, constructor contexts, overload preference and
  Apex conversion rules through shared resolution infrastructure.
- Expand source inheritance, descendants and override-family behavior only
  where evidence establishes the contract.
- Refresh differentials after each coherent capability slice.

**Acceptance criteria:**

- Every new answer has a Rust unit/conformance test and native/WASM coverage.
- Corpus differences are classified as exact, supported missing, ambiguous,
  unsupported or an evidenced TypeScript defect; none are hidden by fallback.
- Fresh and incrementally edited workspaces return equivalent answers for
  declaration, body, malformed and incomplete edits.

## 3. SOQL, platform and metadata intelligence

**Work:**

- Add host-fed metadata provenance for object, field and explicit child
  relationships; package/namespace visibility and standard child-relationship
  facts are now carried through the Rust contract.
- Expand SOQL binds and polymorphic paths conservatively; child-relationship
  field-path completion is now shared through the Rust metadata resolver.
- Extend reviewed platform signatures and declaration locations without
  guessing unsupported APIs.
- Add typed dependencies for metadata and SOQL consumers; metadata updates now
  prepare those dependencies even before the first semantic source edit.

**Acceptance criteria:**

- Deterministic fixtures cover object, field, relationship, bind, subquery,
  hover, definition, completion and signature-help behavior.
- Missing or ambiguous metadata remains unknown.
- Metadata updates, removals and project-layout changes match fresh rebuilds.
- Native and WASM answers and failure behavior are equivalent.

## 4. Semantic ownership and host slimming

**Work:**

- Inventory retained TypeScript Apex structures, generated declaration inputs,
  open-document syntax, LWC indexes and cross-language links.
- Mark each structure as authoritative Rust computation, required TypeScript
  host/TS7/LWC integration, or transitional duplication.
- Move one complete semantic subsystem at a time; avoid a permanent shared
  facts-plus-two-engines architecture.
- Measure binding payload size, serialization time, allocations and retained
  capacity for each transfer.

**Acceptance criteria:**

- No removed TypeScript structure is still required by LWC, TS7, LSP routing or
  declaration source maps.
- Rust-selected measurements distinguish Rust-authored answers, unsupported
  answers and genuine fallback; no silent TypeScript parity fallback exists.
- Native/WASM conformance, lifecycle stress and integrated benchmarks pass
  before each ownership change.

## 5. LWC and generated declarations

**Work:**

- Define which Apex/SObject facts generated declarations and LWC/module
  resolution consume.
- Feed authoritative Rust semantic facts into the existing TypeScript host
  adapters where that reduces duplicate computation.
- Keep TypeScript language services, TS7 protocol integration, VS Code and
  filesystem/network scheduling in TypeScript.

**Acceptance criteria:**

- Existing declaration, LWC, template, module, label and TS7 tests remain
  green with production routing unchanged.
- Generated declarations are byte-equivalent when semantics are unchanged.
- Source maps and unsaved-overlay navigation retain correct versions and
  offsets.

## 6. Integrated performance and reliability

**Work:**

- Extend equivalent workloads across all four corpora for startup, first edit,
  sustained edits, declaration changes, additions, removals, dependency
  invalidation, warm queries, binding overhead, RSS, peak memory and lifecycle.
- Add malformed/incomplete, fresh-vs-incremental and packaged editor sessions.
- Run native/WASM lifecycle and cross-platform CI gates.

**Acceptance criteria:**

- Reports include workload identity, corpus revision, phase boundaries and
  fallback/unsupported counts.
- Performance claims use equivalent inputs and report regressions explicitly.
- Decision 9 reliability gates pass for the adopted subsystem on every
  supported platform before any production-routing proposal.

## Current unresolved architectural decisions

- Whether dependency construction should be bounded eager, incrementally
  populated, or query-lazy after phase profiling.
- The first semantic subsystem whose TypeScript index can be removed without
  weakening LWC, TS7 or generated-declaration behavior.
- The representation and ownership of declaration-context positions shared by
  Rust queries and TypeScript source maps.
- The minimum authoritative metadata contract needed for standard relationships
  and SOQL without moving Salesforce network/configuration concerns into Rust.

## Actual blockers

- No implementation blocker is currently known.
- Cross-platform packaged-editor evidence and scheduled fuzzing remain
  verification work, not reasons to change production routing.
- The first-edit dependency spike is a measured performance regression risk
  until phase profiling selects and verifies a design.
