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
| Signature help | `signatureHelp`, `callTargets` | **Partial** | Rust now presents accessible source method and declared-constructor overloads through Node/WASM, including UTF-16 parameter ranges and active-parameter fallback. It does not yet select the preferred overload from typed arguments, and field initializers, platform signatures, complete access/context parity and malformed-edit differentials remain open. |
| Incremental declarations/documents | `ApexIndex.update*`, open-document store | **Partial** | Rust has incremental file replacement, open-document parsing, body identities and conservative name-based invalidation. Resolved typed dependencies and fresh-query equivalence are open. |
| LWC, templates, modules, labels | `LwcIndex`, `NamedIndex`, `LinkIndex`, semantic queries | **Deferred** | Outside the current Apex-first Rust sequence; include in the parity target only after the connected Apex/SObject/SOQL pipeline is established. |
| Node/WASM experimental workspace | shared native API | **Partial** | Both expose source index, expression inference, definition, references, metadata/SOQL resolution and initial signature help. Hover and completion candidates are absent; signature selection and query coverage remain partial. |
| Correctness differential suite | TypeScript tests and Apex corpora | **Partial** | `scripts/rust-semantic-differential.mjs` compares sampled source member-access definitions on the pinned Apex projects and reports parity categories. The initial run is recorded in `docs/rust-intelligence-engine.md`; metadata/SOQL and damaged-edit query comparisons remain open. |
| Comparable performance and memory | TypeScript and Rust corpus harnesses | **Partial** | `scripts/rust-semantic-benchmark.mjs` checks exact TypeScript/Rust definition answers before timing a shared sampled subset on all four pinned corpora. Warm queries, position-only edits, sustained edits, retained Rust capacity and process peak RSS are measured; see the 2026-12-17 checkpoint. Indexing remains slower in this harness, workload coverage is narrow, and these are single-host measurements rather than production evidence. |

## Implementation order selected from the gaps

1. Expand the shared differential workload beyond sampled member definitions:
   fresh-index and edit-sequence equivalence, metadata/SOQL, references, hover
   and signature help; model the corpora's package layouts rather than treating
   each as one project.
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

The first shared benchmark is evidence for warm definition-query performance
only. It is not a production-readiness gate: cold indexing is not yet phase-
equivalent (the TypeScript harness includes a prebuilt workspace model), and
the benchmark's 40/200 edits repeatedly change one position-only file rather
than simulating normal editor edits across a project.

Production routing remains unchanged until the subsystem reliability gates in
decision 9 are met. Apex behavior without sufficient source or metadata evidence
stays unknown rather than guessed.
