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
| Workspace/project/package lookup | `ApexIndex`, `WorkspaceModel` | **Partial** | Explicit layout, package dependencies, namespace visibility and ambiguity are covered; some Apex visibility/package rules remain conservative. |
| Source inheritance/member lookup | `resolveMember`, `ancestors` | **Partial** | Source ancestors, nearest overload signatures and cycles are covered; platform ancestors, descendants and override families are absent. |
| Locals, parameters, lexical scopes | `FileResolver` scope/name resolution | **Partial** | Rust HIR tracks locals, parameters, scopes and shadowing; constructor initializers, loop/switch edge cases and all declaration forms need differential coverage. |
| Access and static context | `memberAccess`, resolver receiver checks | **Partial** | Source access, static/instance filtering, `this` and `super` receivers, and nested/dotted type receivers are covered in subsets; full static-context rules remain open. |
| Overloads and conversions | `selectOverloads`, `fit`, `callTargets` | **Partial** | Arity, exact matches, source-subtype compatibility and known primitive/collection groups work; definitely incompatible candidates are removed and `maybe` candidates remain ambiguous. Platform type conversions and the complete Apex conversion lattice remain open. |
| Expression typing | `FileResolver.evaluate` | **Partial** | Literals, locals, selected operators, source fields/calls, collection operations, simple source `new`, and simple casts exist. A local argument flowing to a selected overload works; construction/cast expressions nested as call arguments, arrays/initializers, SOQL results and broad Apex conversion rules remain incomplete. |
| Platform classes and methods | platform/index-backed types and curated return rules | **Partial** | String and selected List/Set/Map return forms are hard-coded; broad standard-library signatures, static platform types, and platform inheritance are absent. |
| Generics and collections | `elementType`, `mapTypes`, collection signatures | **Partial** | List/Set/Map indexing and selected nested key/value/element propagation work. Iterator chaining is unverified; custom Apex generic classes are intentionally not inferred. |
| SObject and field metadata | `SObjectIndex`, `schemaSymbols` | **Partial** | Rust accepts host-fed object/field facts, maps known metadata types to Apex primitives, and resolves metadata fields for chained source inference and definition. Project/namespace precedence, describes/snapshot provenance, field-kind richness and generated typings remain open. |
| Relationships and child relationships | `SObjectView`, relationship traversal | **Partial** | Unique relationship names resolve from supplied lookup references; ambiguity and missing metadata remain unknown. Cross-project namespace visibility and standard child relationships supplied by describes are not yet modeled. |
| Inline SOQL | SOQL positions, `soqlField`, SOQL symbol/hover/completion paths | **Partial** | Rust parser/position syntax recognizes query clauses, fields, binds, subqueries and relationships. Shared metadata resolution now answers field paths, child subqueries, object/relationship definitions and hover. Full Apex/SOQL bind semantics, polymorphic paths, standard describe child relationships and completion remain open. |
| Definition | `SemanticWorkspace.definitions` | **Partial** | Experimental Node/WASM APIs resolve supported locals, source types/members, chained instance receivers, nested dotted static receivers, constructed source types and host-fed metadata fields. SOQL and platform targets remain open. Construction follows TypeScript by navigating to the type declaration; constructor signatures are a separate query gap. |
| References | `SemanticWorkspace.references` | **Partial** | Rust source references include locals and supported member/type uses; no SObject/SOQL/LWC cross-language links, and searches are workspace walks rather than cached indexes. |
| Hover | `apexHover`, `templateHover` | **Partial** | SOQL object/field/relationship hover is backed by shared metadata and exposed through both bindings; source-signature and metadata provenance formatting remain open. |
| Completion | `apexCompletion`, `nameItems`, SOQL and constructor-field paths | **Missing** | Rust provides position syntax only, not completion candidates/items. |
| Signature help | `signatureHelp`, `callTargets` | **Missing** | Call position and active parameter are parsed, but no Rust signature query or overload presentation exists. |
| Incremental declarations/documents | `ApexIndex.update*`, open-document store | **Partial** | Rust has incremental file replacement, open-document parsing, body identities and conservative name-based invalidation. Resolved typed dependencies and fresh-query equivalence are open. |
| LWC, templates, modules, labels | `LwcIndex`, `NamedIndex`, `LinkIndex`, semantic queries | **Deferred** | Outside the current Apex-first Rust sequence; include in the parity target only after the connected Apex/SObject/SOQL pipeline is established. |
| Node/WASM experimental workspace | shared native API | **Partial** | Both expose the same limited source index, expression inference, definition and references; hover/completion/signature and metadata inputs are absent. |
| Correctness differential suite | TypeScript tests and Apex corpora | **Partial** | `scripts/rust-semantic-differential.mjs` compares sampled source member-access definitions on the pinned Apex projects and reports parity categories. The initial run is recorded in `docs/rust-intelligence-engine.md`; metadata/SOQL and damaged-edit query comparisons remain open. |
| Comparable performance and memory | TypeScript and Rust corpus harnesses | **Partial** | Rust has indexing/update and retained-capacity evidence. Equivalent semantic-query latency, TypeScript comparisons, RSS/peak workload measurements and query-result storage accounting are open. |

## Implementation order selected from the gaps

1. Complete the source pipeline first: expression-child typing, overload
   compatibility, nested/dotted receiver resolution, constructors, and shared
   source member candidates.
2. Add TypeScript-recorded cross-backend differential fixtures, including
   incomplete edits and overload/visibility ambiguities.
3. Add explicit host-fed Salesforce metadata facts, then compose SObject
   relationships and SOQL places over the existing Rust position syntax.
4. Compose definition, references, hover, completion and signature help over
   shared results and expose one matching Node/WASM contract.
5. Replace lexical-name invalidation with resolved dependency kinds only as
   query dependencies become available; compare every edited workspace with a
   fresh build.
6. Extend the corpus harness to run equivalent TypeScript/Rust query and edit
   workloads, report latency distributions, invalidation counts, retained
   capacity, process RSS and peak memory. Keep non-equivalent measurements
   explicitly labeled.

Production routing remains unchanged until the subsystem reliability gates in
decision 9 are met. Apex behavior without sufficient source or metadata evidence
stays unknown rather than guessed.
