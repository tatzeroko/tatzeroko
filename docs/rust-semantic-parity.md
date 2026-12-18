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
| Platform classes and methods | platform/index-backed types and curated return rules | **Partial** | Rust now shares a conservative platform return-type catalog for common String, Date, Datetime, numeric, JSON, System, Math, Blob and Id calls. Platform declaration locations, broad standard-library signatures, static platform completion and platform inheritance remain absent. |
| Generics and collections | `elementType`, `mapTypes`, collection signatures | **Partial** | List/Set/Map indexing and selected nested key/value/element propagation work. Iterator chaining is unverified; custom Apex generic classes are intentionally not inferred. |
| SObject and field metadata | `SObjectIndex`, `schemaSymbols` | **Partial** | Rust accepts host-fed object/field facts, maps the supported describe field-type vocabulary to Apex primitives (including long text, encrypted/multiselect, integer, base64, location and address), and resolves metadata fields for chained source inference and definition. Project/namespace precedence, describes/snapshot provenance, field-kind richness and generated typings remain open. |
| Relationships and child relationships | `SObjectView`, relationship traversal | **Partial** | Unique relationship names resolve from supplied lookup references and explicit describe child-relationship facts, with provenance preserved for definitions; ambiguity and missing metadata remain unknown. Cross-project namespace visibility and broader polymorphic relationship rules remain open. |
| Inline SOQL | SOQL positions, `soqlField`, SOQL symbol/hover/completion paths | **Partial** | Rust parser/position syntax recognizes query clauses, fields, binds, subqueries and relationships. Shared metadata resolution now answers field paths, explicit or derived child subqueries, object/relationship definitions, hover and basic object/field completion. Full Apex/SOQL bind semantics, polymorphic paths and relationship-path completion remain open. |
| Definition | `SemanticWorkspace.definitions` | **Partial** | Experimental Node/WASM APIs resolve supported locals, source types/members, chained instance receivers, nested dotted static receivers, constructed source types and host-fed metadata fields. SOQL and platform targets remain open. Construction follows TypeScript by navigating to the type declaration; constructor signatures are a separate query gap. |
| References | `SemanticWorkspace.references` | **Partial** | Rust source references include locals and supported member/type uses; a deterministic operation differential now compares overload and inherited-member references through native and WASM. No SObject/SOQL/LWC cross-language links, and searches are workspace walks rather than cached indexes. |
| Hover | `apexHover`, `templateHover` | **Partial** | SOQL object/field/relationship hover and source-symbol hover are backed by the shared resolver and exposed through both bindings. Source-local type display, metadata provenance formatting and malformed-query coverage remain open. |
| Completion | `apexCompletion`, `nameItems`, SOQL and constructor-field paths | **Partial** | Rust exposes metadata-backed SOQL object/field candidates, including child-relationship field paths, and source-member candidates through Node/WASM, including replacement ranges and access/static filtering. Constructor-field and bind candidates remain open. |
| Signature help | `signatureHelp`, `callTargets` | **Partial** | Rust now presents accessible source method and declared-constructor overloads through Node/WASM, including UTF-16 parameter ranges, field initializers and active-parameter fallback. Typed literal/local arguments now select a unique compatible overload, and the operation differential covers overload help in both bindings. Platform signatures, complete access/context parity and malformed-edit differentials remain open. |
| Incremental declarations/documents | `ApexIndex.update*`, open-document store | **Partial** | Rust has incremental file replacement, open-document parsing, body identities, typed source/member/name/metadata dependencies, fresh-query equivalence tests, and native/WASM invalidation statistics. Broader malformed-edit and production adoption work remains open. |
| LWC, templates, modules, labels | `LwcIndex`, `NamedIndex`, `LinkIndex`, semantic queries | **Deferred** | Outside the current Apex-first Rust sequence; include in the parity target only after the connected Apex/SObject/SOQL pipeline is established. |
| Node/WASM experimental workspace | shared native API | **Partial** | Both expose source index, expression inference, definition, references, source hover, metadata/SOQL resolution, signature help and metadata/source completion. Richer metadata provenance and malformed-query coverage remain partial. |
| Correctness differential suite | TypeScript tests and Apex corpora | **Partial** | `scripts/rust-semantic-differential.mjs` compares sampled source member-access definitions; both engines receive the scanned layout and the source-metadata objects and fields parsed from the corpus sobject files. The artifact `artifacts/rust-semantic-differential-with-source-metadata.json` records 18,160 exact, 1,279 TypeScript-only, 19 conflicting, 95 TypeScript-ambiguous and 2 Rust-only answers across 47,525 queries. The remaining TypeScript-only classifications are 739 nested-type/enum/static, 491 platform/metadata, 48 receiver-inference/scope and 1 source-member/inheritance case; the 19 conflicts are 18 nested-type/enum/static and 1 platform/metadata. Declaration-signature type references now use the shared Rust resolver. This classification is evidence-guiding and does not assert that a TypeScript-only platform answer is correct. `scripts/rust-semantic-operations.mjs` compares definitions, references, signature help, SOQL completion, SOQL hover and metadata definitions; `scripts/rust-semantic-edit-differential.mjs` compares source/metadata edits with fresh Rust workspaces and TypeScript; `scripts/rust-semantic-probe.mjs` probes a targeted list of positions against both engines for triaging individual shapes. Broader corpus query sampling and damaged-edit coverage remain open. |
| Comparable performance and memory | TypeScript and Rust corpus harnesses | **Partial** | `scripts/rust-semantic-benchmark.mjs` checks exact TypeScript/Rust definition answers before timing a shared sampled subset on all four pinned corpora. Warm queries, position-only edits, sustained edits, retained Rust capacity and process peak RSS are measured; see the 2026-12-17 checkpoint. Indexing remains slower in this harness, workload coverage is narrow, and these are single-host measurements rather than production evidence. |

## Implementation order selected from the gaps

1. Expand the shared differential workload beyond sampled member definitions:
   fresh-index and edit-sequence equivalence, metadata/SOQL, references, hover,
   completion and signature help; broader corpus sampling and damaged-edit query
   comparisons remain open.
2. Use the classified source-definition evidence before expanding platform
   support. Across 47,525 queries, the reproducible heuristic groups the
   1,279 TypeScript-only answers as 739 nested-type/enum/static syntax and 491
   platform/metadata, with 48 receiver-inference/scope and 1 source
   member/inheritance cases; the 19 differing answers are 18
   nested-type/enum/static and 1 platform/metadata. These are prioritisation
   signals, not correctness proofs, and TypeScript is not treated as
   authoritative for unresolved platform APIs.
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
