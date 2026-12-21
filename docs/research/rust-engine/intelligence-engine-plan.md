# Rust intelligence engine: remaining work and milestones

**Baseline:** continuation of `54cb71c` integrated with `origin/main` at
`84a25e4` on 2026-12-17. The integration worktree is
`feat/rust-intelligence-engine-continuation`. Production routing is unchanged.

This is the implementation inventory for decision 9's one authoritative
computational engine. “Partial” means only the explicit supported subset is
safe to answer; unsupported or ambiguous cases must remain unknown. TypeScript
is the behavior reference for correct well-formed cases, not an authority to
copy known defects.

## Continuation progress

- The continuation worktree is based on the preserved remote checkpoint
  `origin/feat/rust-intelligence-engine` at `54cb71c` and contains a merge of
  current `origin/main` (`84a25e4`); it has not been pushed. During setup, the
  merge command was first run in the research worktree by mistake, creating
  merge commit `4c49218` on its local branch. No research commits or files were
  lost; the remote checkpoint still points at `54cb71c`. Do not rewrite either
  worktree as cleanup.
- Rust baseline on the synchronized source: `cargo test --workspace` passed
  before the first continuation change (123 unit tests, 18 integration/property
  tests, plus doctests). `pnpm build` passed. The pinned corpus differential
  reproduced the checkpoint counts exactly: 47,525 sampled positions; 9,718
  TypeScript-unique exact matches; 9,709 TypeScript-only; 21 different and 95
  TypeScript-ambiguous, with no Rust-only answers. It remains a single-project
  Rust comparison and is not a parity claim. Full JSON:
  `artifacts/rust-semantic-differential-continuation.json`.
- New Rust regression coverage reproduces #241: nested declarations must be
  visible only when every enclosing type is visible. The test failed before
  the fix (a globally visible inner type leaked through a public outer type),
  then passed after `WorkspaceIndex::visibility` checked each enclosing
  declaration. The fix keeps the top-level path allocation-free.
- Node and WASM semantic workspace bindings now accept the host-scanned project,
  package-unit, dependency, namespace, and package/version ID layout before
  indexing files. A cross-project, namespaced dependency visibility test passes
  through both bindings. The corpus differential now transfers this same layout
  to Rust and TypeScript; refreshed results are in
  `artifacts/rust-semantic-differential-layout.json`. Before the for-each fix,
  source-definition totals were unchanged from the earlier single-project run,
  so the layout handoff alone did not explain the semantic misses.
- A corpus mismatch in `fflib_QueryFactory.toSOQL` showed that typed for-each
  locals were lowered after their body and captured the loop keyword instead
  of the declared identifier. Rust HIR now lowers the iterable first, declares
  the typed local before the loop body, and resolves methods on that local; a
  focused regression test failed before the fix and passes after it.
  Re-running the same source-definition workload increased exact matches from
  9,694 to 9,913 (+219) across the four pinned corpora, without Rust-only
  answers. Enum values and enclosing-prefix lookup then raised the refreshed
  total to 10,212. Per-corpus results are in
  `artifacts/rust-semantic-differential-for-each.json`; the workload still
  includes out-of-scope positions and is not a parity or adoption claim.
- The next corpus mismatch was `SortOrder.ASCENDING` inside a nested
  `Ordering` class. Enum values are now treated as implicit static members, and
  simple nested type lookup walks enclosing declaration prefixes so sibling
  nested types resolve from inner bodies. Core and binding regressions cover both
  cases; the differential artifact is being refreshed after the fix.
- Added `scripts/rust-semantic-operations.mjs`, a deterministic operation-level
  differential fixture covering overload definition, inherited-member
  definition, source references and signature help. It runs against both
  bindings (`native` and `wasm`) and currently passes all five operations in
  each backend. This is the first reusable M0 operation manifest beyond the
  corpus definition sampler.
- Signature help now uses inferred literal/local argument types to select a
  unique compatible source overload instead of only using arity and cursor
  position. Native/WASM coverage verifies the typed choice, while ambiguous or
  unsupported arguments retain the conservative fallback.
- Rust now exposes metadata-backed SOQL object and field completion through the
  same Node/WASM workspace interface as references, SOQL hover/definition and
  signature help. The operation differential covers all of those query classes,
  and the edit differential compares source/metadata updates with fresh Rust
  workspaces and the TypeScript reference. Source-member completion and
  relationship-path completion remain intentionally unanswered.
- The shared resolver now also powers source-member completion and source-symbol
  hover through both Node and WASM. Completion applies inherited members,
  visibility and static/instance filtering; hover returns a unique declaration
  and conservative signature text. Production routing remains unchanged.
- `rust-semantic-benchmark.mjs` now reports workspace scan, source reads,
  workspace construction and file indexing separately. Its own output marks
  the shared host layout. Representative multi-file edits, operation-mix
  coverage, repeated isolated measurements and equivalent peak-RSS runs remain
  to be implemented; no new cross-engine performance conclusion is drawn yet.
- The first full native/WASM build was blocked because the pinned
  `wasm-bindgen-cli` was absent. Version `0.2.130` was installed under the
  approved temporary directory `/private/var/folders/p0/4gyrpbld6q33nyg143qch4v40000gp/T/tatzeroko-wasm-tools`;
  full native/WASM build and conformance suite now pass (135 conformance tests).
  Rust workspace tests pass (126 unit tests plus integration/property and
  conformance tests). `rust-objcopy` still emits the known missing `libLLVM.dylib`
  strip-warning, but artifact generation completes.

## Responsibility inventory

| Subsystem | Rust engine | TypeScript core / host | State and remaining work |
|---|---|---|---|
| Text, syntax, positions | Lossless Apex lexer/parser, UTF-16 maps, recovery, incremental block reparsing, SOQL position syntax | File reading, LSP positions, text-document lifecycle; TypeScript tokenization still participates in semantic resolution | Rust has duplicate syntax/document state when TypeScript tokenizes the same open Apex text. Move query inputs/results across a coarse boundary, then remove the redundant TypeScript semantic tokenization per adopted subsystem. |
| Apex facts/declarations | Facts extraction, shared file lowering, position-free type/member identities, declaration positions | Project discovery and model; currently still builds the production Apex index and symbol pool | Facts are mature under decision 8 conformance. Semantic declarations/indexing are partial; avoid retaining a second full set of declarations after a subsystem becomes authoritative. |
| Workspace/package visibility | Explicit project/unit/dependency model, interning, type/member indexes, deterministic per-file updates | `WorkspaceModel` parses `sfdx-project.json`, tracks projects and package directories, file watcher/scheduler | Node/WASM accept host-fed layout before file indexing; the corpus differential transfers it. Metadata and broader operation/edit comparisons are still missing. |
| Source semantic resolution | Type lookup, inheritance, members/access subsets, local bindings, inference, definitions, references, source signature help | `ApexIndex`, `FileResolver`, `SemanticWorkspace` query modules | Partial: typed overload selection, constructor contexts, complete Apex visibility/static rules, richer platform signatures, references indexing, hover formatting and all malformed edits. Dependency invalidation now records typed source identities while retaining names for unresolved/ambiguous cases; broader adoption remains open. |
| Metadata and SOQL | Host-fed object/field/relationship facts, some Apex field inference, SOQL field/object/relationship resolution and hover | SObject index, org snapshots/describes, schema cache, SOQL path and typings integration | Partial: provenance/precedence across project and namespace, standard describe child relationships, polymorphic paths, binds, richer field kinds and complete metadata invalidation. The host must continue to fetch/validate org metadata. |
| LWC and named declarations | No LWC/template/module/label engine yet | `LwcIndex`, `NamedIndex`, `LinkIndex`, generated declaration registry, module links and template answers | Deferred in the parity matrix. Implement only after the Apex/SObject/SOQL workspace facts and their ownership contract stabilize. Preserve #243 exposure and #245 declaration-registry behavior. |
| Editor operations | Definition, references, source hover/member completion, SOQL hover/definition/completion, source signature help through experimental Node/WASM APIs | LSP routing, TypeScript 7 overlay, request scheduling, fallback/status and TypeScript plugin | These editor queries are Rust-owned only in the experimental interface; all production routing/fallback behavior remains TypeScript responsibilities. |
| Bindings | Node-API and wasm-bindgen conversions over core types | `packages/native` unified TypeScript API and backend selection | Keep bindings conversion-only. Add matching APIs to both bindings and conformance tests together; no semantic rules in either binding. |
| Generated declarations | No generation | TypeScript emitter and plugin/server delivery | Host/editor integration responsibility unless a future subsystem boundary explicitly moves declaration content computation. Do not port source-map or registry mechanics just because they touch semantic data. |

### Duplication and invalidation risks

- Rust already owns parsed source, body HIR, declaration indexes, metadata
  indexes and query logic. TypeScript currently owns parallel Apex indexes,
  lexing/resolution, SObject and LWC/named indexes. Adoption must move a whole
  representation and its consumers together; otherwise both languages pay to
  compute and retain the same state.
- Rust body invalidation records resolved source type/member identities and
  metadata identities, while retaining lexical names only for unresolved or
  ambiguous resolution. The graph is measured through edge counts, retained
  capacity, invalidation breadth and update latency. Continue proving fresh-index
  equivalence after declaration, layout, metadata, add/remove and edit
  operations before production adoption.
- Rust stores interned workspace names and body-local compact spellings;
  TypeScript uses a symbol pool and compact typed-array indexes. Compare the
  owned representations and process costs independently. Do not retain
  translated copies across the binding as a second long-lived index.
- Disk scanning, manifests, file events, org authentication/networking,
  scheduling, LSP/VS Code routing, status, TypeScript plugin, and fallback
  policy remain TypeScript responsibilities under decisions 8 and 9.

## Dependency-ordered milestones

### M0 — Reproducible differential and comparable evidence

1. Model the same project/package layout and metadata inputs in both engines.
2. Compare multiple operations (definitions, references, inference,
   signature-help, SOQL resolution/hover) on deterministic supported and
   unsupported positions, recording exact, missing, extra, ambiguous and
   differing answers with minimized source context.
3. Replay deterministic edit sequences (body, declaration, dependency/layout,
   metadata, file add/remove, malformed intermediate states); compare every
   incremental answer with a fresh workspace and the TypeScript reference.
4. Split cold-index phases identically: workspace scan/read, project model or
   Rust layout construction, parse/facts/lowering/index, and binding/result
   conversion. Keep phase totals and subphases explicit.
5. Measure representative warm query mixes and realistic multi-file typing,
   declaration, dependency and metadata edits. Run each engine in isolated,
   comparable processes with repeated trials, RSS snapshots and OS peak RSS;
   report Rust-owned retained capacity separately.

**Acceptance:** pinned inputs/hashes and exact commands; repeated results with
per-run distributions; identical query/edit manifests and phase boundaries;
no silently skipped errors; both bindings tested for answer conformance; a
baseline report that states limitations instead of extrapolating.

### M1 — Source semantic correctness core

Complete source calls and body resolution: typed preferred overload selection,
constructor call contexts, scope/declaration forms, access/static context,
conversions and supported platform signatures. Carry the merged #241 nested
visibility and #242 per-context SObject-shape tests into the Rust-facing
conformance suite; retain existing overload, inner type, namespace and recovery
coverage.

**Acceptance:** operation-level differential passes for all pinned well-formed
source fixtures and selected corpus workloads; damaged-code loss/wrong-answer
score is no worse than the reference when scored against intact-file facts;
every mismatch is classified; fresh and incrementally edited workspace answers
match after all declared edit classes.

### M2 — Unified metadata/Apex/SOQL workspace

Make host-fed project metadata provenance and precedence explicit; complete
relationship traversal, child relationships, SOQL bind/polymorphic behavior
where evidence is available, and dependency-aware invalidation. Carry #244
standard-object semantics and #243 exposure updates/removal as relevant
fixtures, without guessing fields or visibility.

**Acceptance:** deterministic metadata fixtures and recorded corpus inputs
cover project, namespace and org-source precedence; unique/ambiguous/missing
answers agree with TypeScript or are justified corrections; metadata and layout
changes produce fresh-index-equivalent queries in both bindings.

### M3 — Complete supported editor query surface

Add shared source hover and completion candidates, finish references and
signature-help overload selection, then expose coarse operations through both
bindings. Carry #240 source-range mapping as host integration acceptance and
#245 generated declaration registry as host behavior, not Rust registry
mechanics.

**Acceptance:** response contracts and differential fixtures for every query;
UTF-16/source ranges verified through Node and WASM; completion ordering and
ambiguity deterministic; malformed edits recover without stale answers.

### M4 — LWC and cross-language semantics

Only after M2's workspace/metadata ownership is stable, decide the cohesive
transfer boundary for LWC, templates, named declarations, links and module
relationships. Preserve Salesforce extension coexistence and avoid duplicating
answers outside Tatzeroko's routing boundary.

**Acceptance:** merged #243 exposure behavior, generated module/name and
reference/hover/completion fixtures pass; declared project boundaries are
honored; TypeScript no longer computes the adopted Rust-owned representation.

### M5 — Adoption and TypeScript removal, subsystem by subsystem

Measure, fuzz, package and lifecycle-test each complete subsystem before
changing routing. Remove the corresponding TypeScript semantic implementation
only after native and WASM coverage and fallback reliability are established.
Keep host integration and non-computational TypeScript services.

**Acceptance:** decision 9 gates pass on all supported OS/targets: conformance
and corpora, damaged code, lifecycle/teardown, native packaging and WASM
fallback, failure reporting, latency/indexing/retained memory, fuzzing and
Salesforce coexistence. Routing changes are separate reviewed changes; no
production route changes during M0–M4.

## Immediate continuation sequence

1. Expand M0 with host metadata inputs, broader query/edit operations, and
   representative multi-file edits; verify incremental answers against fresh
   indexes.
2. Complete repeated isolated-process cold/warm/RSS measurements using the
   shared layout and explicit phase boundaries.
3. Classify the remaining source-definition misses, then begin M1 at the
   highest observed correctness gap rather than adding isolated queries.
