# Rust intelligence engine roadmap

Status: in progress on `feat/rust-intelligence-engine`. TypeScript remains the
production default until each subsystem meets decision 9's reliability gates.

## Architecture

`tatzeroko-core` owns computation over source and Salesforce metadata. Its
semantic layer will lower the existing syntax tree and facts into position-free
declarations and body representations, build project-aware indexes, and answer
editor questions. Source positions are maintained separately for mapping
answers back to text. The Node-API and WebAssembly crates remain conversion-only
bindings; TypeScript retains file access, scheduling, LSP/editor integration,
Salesforce authentication and configuration.

The TypeScript semantic implementation remains the behavioral reference during
migration. Differences must be classified as corrections or regressions and
covered by tests. No subsystem becomes automatic native/WASM default until it
passes decision 9's correctness, damaged-input, lifecycle, platform, failure,
resource and robustness gates.

## Ordered milestones

1. **Semantic foundation (active):** define position-free identities for types
   and members; keep offsets out of their equality and hashing; test identity
   stability and document what edits change identity.
2. **Lowering:** derive file signatures and body representations from the
   Rust syntax tree, with position tables kept separate; establish fixture and
   differential checks against TypeScript facts and semantic answers.
3. **Workspace model and indexes:** model project/unit ownership, declarations,
   metadata and name lookup; define deterministic replacement/removal behavior.
4. **Resolution and visibility:** resolve names, members, inheritance and
   access using explicit project context; add overload and generic behavior
   only with correctness fixtures.
5. **Incremental engine:** measure fresh recomputation first, then implement
   dependency invalidation and early cutoff. Revisit custom invalidation versus
   Salsa only with repository-reproducible evidence and an explicit decision.
6. **Editor queries:** migrate definitions, references, hover, completion,
   signature help and scope questions as cohesive query groups.
7. **Salesforce and cross-language semantics:** add metadata-backed types,
   SObjects, LWC and SOQL relationships without crossing undeclared project
   boundaries.
8. **Bindings and adoption gates:** expose coarse operations through both
   bindings, prove conformance and resource behavior on pinned corpora, then
   propose any default-routing change separately.

## Initial milestone acceptance

- Stable keys contain semantic ownership/name components, never source offsets.
- A move-only edit preserves keys; renames, owner/file moves and same-name
  ordinal changes are documented identity changes.
- Rust unit tests and workspace checks pass.
- No TypeScript production routing or native default changes.

## Evidence and open decisions

Experiment E found position-free `TypeKey(file, qualified name path)` and
`MemberKey(type, kind, name, ordinal)` useful for limiting invalidation after
text movement. It also found custom invalidation leaner/faster in its measured
workloads while Salsa provided more precise automatic dependencies. Neither
incremental strategy is selected here. See the 2026-12-11 Experiment E
checkpoint and decisions 8 and 9.

Still open: semantic identity treatment for overload insertion/reordering;
workspace/project key representation; metadata identity and precedence;
incremental framework choice; subsystem order after the foundation; and the
native/WASM adoption point for each subsystem.
