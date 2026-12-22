# Rust semantic feature parity

This matrix compares the existing TypeScript semantic workspace
(`packages/core/src/semantic/`, `packages/core/src/index/infer.ts`) with the
experimental Rust engine (`crates/tatzeroko-core/src/semantic_db.rs`,
`inference.rs`, `positions.rs`, and the Node/WASM workspace bindings).
“Implemented” means the Rust path has matching behavioral coverage, not merely
a data structure or parser node. “Partial” means Rust answers a documented
subset and returns unknown/empty outside it. “Missing” means no Rust query
exists. “Deferred” means intentionally outside the current Apex-first engine
sequence; it is not a parity claim.

| Capability | TypeScript reference | Rust status | Current Rust contract / evidence |
|---|---|---|---|
| Apex declaration extraction | `extractApexFacts`, Apex index | **Partial** | Rust facts and declaration lowering have conformance fixtures; malformed-source and platform edge cases remain. |
| Workspace/project/package lookup | `ApexIndex`, `WorkspaceModel` | **Partial** | Core and both bindings accept host-scanned project/package layouts, dependencies, namespace visibility and ambiguity. The corpus differential now supplies the same layout to both engines. Nested type visibility must be the intersection of every enclosing declaration's visibility; regression coverage for #241 is now in Rust. |
| Source inheritance/member lookup | `resolveMember`, `ancestors` | **Partial** | Source ancestors, nearest overload signatures and cycles are covered; platform ancestors, descendants and override families are absent. |
| Locals, parameters, lexical scopes | `FileResolver` scope/name resolution | **Partial** | Rust HIR tracks locals, parameters, scopes and shadowing; typed for-each locals now become visible in the loop body and resolve receiver methods. Constructor initializers, switch edge cases and other declaration forms need differential coverage. |
| Access and static context | `memberAccess`, resolver receiver checks | **Partial** | Source access, static/instance filtering, enum values as implicit static members, `this` and `super` receivers, and nested/dotted type receivers are covered in subsets; full static-context rules remain open. |
| Overloads and conversions | `selectOverloads`, `fit`, `callTargets` | **Partial** | Arity, exact matches, source-subtype compatibility and known primitive/collection groups work; definitely incompatible candidates are removed and `maybe` candidates remain ambiguous. Platform type conversions and the complete Apex conversion lattice remain open. |
| Expression typing | `FileResolver.evaluate` | **Partial** | Literals, locals, source-field receivers, selected operators, source fields/calls, collection operations, qualified source `new`, simple casts, and an evidence-backed subset of String/Date/Datetime/number/JSON/System/EncodingUtil platform returns exist. Construction/cast expressions nested as call arguments, arrays/initializers, SOQL results and broad Apex conversion rules remain incomplete. |
| Platform classes and methods | platform/index-backed types and curated return rules | **Partial** | Rust now shares a conservative platform return-type catalog for common String, Date, Datetime, numeric, JSON, System, Math, Blob and Id calls. Platform declaration locations, broad standard-library signatures, static platform completion and platform inheritance remain intentionally deferred; the current TypeScript contract also returns no platform signature help. |
| Generics and collections | `elementType`, `mapTypes`, collection signatures | **Partial** | List/Set/Map indexing and selected nested key/value/element propagation work. Iterator chaining is unverified; custom Apex generic classes are intentionally not inferred. |
| SObject and field metadata | `SObjectIndex`, `schemaSymbols` | **Partial** | Rust accepts host-fed object/field facts, maps the supported describe field-type vocabulary to Apex primitives (including long text, encrypted/multiselect, integer, base64, location and address), and resolves metadata fields for chained source inference and definition. Project-scoped snapshots and provenance are covered; broader package/namespace precedence, field-kind richness and generated typings remain open. |
| Relationships and child relationships | `SObjectView`, relationship traversal | **Partial** | Unique relationship names resolve from supplied lookup references and explicit describe child-relationship facts, with provenance preserved for definitions. Multi-target polymorphic lookups deliberately remain unresolved in paths and child relationships; ambiguity and missing metadata remain unknown. Cross-project namespace visibility remains open. |
| Inline SOQL | SOQL positions, `soqlField`, SOQL symbol/hover/completion paths | **Partial** | Rust parser/position syntax recognizes query clauses, fields, binds, subqueries and relationships. Shared metadata resolution answers field paths, explicit or derived child subqueries, object/relationship definitions, hover and basic object/field completion. Bind type checking, TYPEOF and dynamic SOQL remain deferred; polymorphic paths stay conservative and unresolved unless the relationship has one target. |
| Definition | `SemanticWorkspace.definitions` | **Partial** | Experimental Node/WASM APIs resolve supported locals, source types/members, chained instance receivers, nested dotted static receivers, constructed source types and host-fed metadata fields. SOQL and platform targets remain open. Construction follows TypeScript by navigating to the type declaration; constructor signatures are a separate query gap. |
| References | `SemanticWorkspace.references` | **Partial** | Rust source references include locals and supported member/type uses; a deterministic operation differential now compares overload and inherited-member references through native and WASM. No SObject/SOQL/LWC cross-language links, and searches are workspace walks rather than cached indexes. |
| Hover | `apexHover`, `templateHover` | **Partial** | SOQL object/field/relationship hover and source-symbol hover are backed by the shared resolver and exposed through both bindings. Source-local type display, metadata provenance formatting and malformed-query coverage remain open. |
| Completion | `apexCompletion`, `nameItems`, SOQL and constructor-field paths | **Partial** | Rust exposes metadata-backed SOQL object/field candidates, including nested lookup paths and cursor-after-dot completion, Apex type candidates after `new`, SObject constructor-field candidates and source-member/name candidates through Node/WASM, including replacement ranges and access/static filtering. Collection locals are conservatively excluded from general expression completion; platform/static completion remains deferred. |
| Signature help | `signatureHelp`, `callTargets` | **Partial** | Rust presents accessible source method and declared-constructor overloads through Node/WASM, including UTF-16 parameter ranges, field initializers, active-parameter fallback, constructor non-inheritance and static/instance context filtering. Typed literal/local arguments select compatible overloads, and malformed call updates are checked against fresh workspaces. Platform signatures remain intentionally deferred because the current TypeScript contract has none. |
| Incremental declarations/documents | `ApexIndex.update*`, open-document store | **Partial** | Rust has incremental file replacement, open-document parsing, body identities, typed source/member/name/metadata dependencies, fresh-query equivalence tests, and native/WASM invalidation statistics. Repaired incomplete methods and malformed signature updates now have fresh/incremental coverage; broader damaged-operation matrices remain open. |
| LWC, templates, modules, labels | `LwcIndex`, `NamedIndex`, `LinkIndex`, semantic queries | **Deferred** | Outside the current Apex-first Rust sequence; include in the parity target only after the connected Apex/SObject/SOQL pipeline is established. |
| Node/WASM experimental workspace | shared native API | **Partial** | Both expose source index, expression inference, definition, references, source hover, metadata/SOQL resolution, signature help and metadata/source completion. Richer metadata provenance and malformed-query coverage remain partial. |
| Correctness differential suite | TypeScript tests and Apex corpora | **Partial** | `scripts/rust-semantic-differential.mjs` compares sampled source member-access definitions; both engines receive the scanned layout and the source-metadata objects and fields parsed from the corpus sobject files. The clean current-head artifact `artifacts/rust-semantic-differential-current-head-54543b4.json` reports 19,142 exact, 306 TypeScript-only, 0 conflicting, 95 TypeScript-ambiguous and 2 Rust-only answers across 47,525 queries. TypeScript-only classifications are 194 nested-type/enum/static, 102 platform/metadata, 10 receiver-inference/scope and 0 source-member/inheritance cases. This classification is evidence-guiding and does not assert that a TypeScript-only platform answer is correct. `scripts/rust-semantic-operations.mjs` compares definitions, references, signature help, SOQL completion, SOQL hover and metadata definitions; `scripts/rust-semantic-edit-differential.mjs` compares source/metadata edits with fresh Rust workspaces and TypeScript; `scripts/rust-semantic-probe.mjs` probes a targeted list of positions for triage. Broader corpus query sampling and damaged-edit coverage remain open. |
| Comparable performance and memory | TypeScript and Rust corpus harnesses | **Partial** | `scripts/rust-semantic-performance.mjs` runs five fresh processes per corpus/backend and records startup, indexing, first body-only edits, structural edits, edit-to-query latency, sustained edits, mixed sequences, retained Rust capacity and process peak RSS. The authoritative current performance report is `docs/rust-performance-checkpoint-2026-12-20.md`; measurements remain single-host evidence rather than production guarantees. |

## Implementation order selected from the gaps

1. Expand the shared differential workload beyond sampled member definitions:
   fresh-index and edit-sequence equivalence, metadata/SOQL, references, hover,
   completion and signature help; broader corpus sampling and damaged-edit query
   comparisons remain open.
2. Use the classified source-definition evidence before expanding platform
   support. Across 47,525 queries, the latest recorded artifact groups the 306
   TypeScript-only answers as 194 nested-type/enum/static syntax, 102
   platform/metadata and 10 receiver-inference/scope cases, with no differing
   answers. These are prioritisation signals, not correctness proofs, and
   TypeScript is not treated as authoritative for unresolved platform APIs.
2. Complete source-call parity: typed preferred overload, constructors in every
   supported call context, access/static edge cases, and shared hover/completion
   candidates.
3. Expand metadata precedence and SOQL semantics from host-fed, reproducible
   facts; maintain conservative behavior where metadata is absent.
4. Add typed dependencies as query consumers become measurable, and compare
   incremental answers with fresh indexes.
5. Extend equivalent corpus query/edit workloads, then decide whether a
   structural change is justified by evidence. Keep non-equivalent results
   explicitly labeled.

The recorded benchmark is evidence for a narrow warm definition-query workload
only. It is not a production-readiness gate: cold-index phases are now
separated, but need repeated runs and representative multi-file edit scenarios
before drawing cross-engine performance conclusions. The existing repeated
comment-prefix edit changes one position-only file rather than simulating
normal editor edits across a project.

Production routing remains unchanged until the subsystem reliability gates in
decision 9 are met. Apex behavior without sufficient source or metadata evidence
stays unknown rather than guessed.
