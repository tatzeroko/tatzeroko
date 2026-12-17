# Rust intelligence engine roadmap

Status: in progress on `feat/rust-intelligence-engine`. The compact position-free
body HIR now includes nested expression and statement nodes, with initial
literal/local/operator/member/overload inference in the Rust workspace index.
TypeScript remains the production default until each subsystem meets decision
9's reliability gates.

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

1. **Semantic foundation (done):** define position-free identities for types
   and members; keep offsets out of their equality and hashing; test identity
   stability and document what edits change identity.
2. **Declarations and structured body lowering (initial slice done):** derive declaration
   signatures from Rust facts and a lexical body HIR from the tolerant syntax
   tree, with position tables kept separate. Body coverage includes methods,
   constructors, accessors, initializers and triggers with complete blocks;
   lexical scopes, typed parameter/local bindings, name questions, nested
   expression nodes and statement/control nodes are recorded. Declaration
   output is checked against TypeScript-recorded facts fixtures.
3. **Workspace model and indexes (initial slice done):** the Rust workspace
   index models project/unit ownership and dependencies, interns names and type
   identities, and supports deterministic per-file replacement/removal.
4. **Resolution and visibility (initial source slice done):** simple and
   qualified type lookup returns only the best-ranked candidates, preserves
   equal-rank ambiguity, and applies lexical inner-type, package dependency,
   namespace and global/`@NamespaceAccessible` rules. Source ancestor lookup,
  inherited member lookup with overload shadowing, conservative source member
  access checks, and local/member/type body name categories exist. Instance
   receiver chains, nested dotted static type receivers and source construction
   are supported; overload selection uses exact matches and conservative
   source-subtype/category compatibility.
5. **Incremental engine (initial conservative slice done):** semantic changes
   invalidate changed bodies and bodies mentioning changed declaration names;
   position-only edits update source mappings without rebuilding indexes.
   Layout changes invalidate all body answers. Revisit custom invalidation
   versus Salsa only with repository-reproducible evidence and an explicit
   decision.
6. **Editor queries (initial navigation slice):** Rust answers source
    definitions and references for visible locals/parameters and supported
    source members/types; experimental Node/WASM bindings expose these
    operations. Rust also has SOQL/metadata queries and initial signature
    help; hover and completion candidates remain future work.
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

## Declaration/body lowering evidence

- `semantic::lower_declarations` produces position-free types and members;
  `DeclarationPositions` stores UTF-16 declaration-name offsets separately.
- `semantic::lower_bodies` produces non-trivia tokens, lexical scopes,
  parameters/local declarations, ordered name questions, nested expression
  nodes and statement/control nodes for executable bodies with complete
  blocks; `BodyPositions` stores corresponding UTF-16 ranges separately.
  Expression and statement nodes use parent indices, while body spellings
  remain interned in the compact body-local arena.
- `changed_bodies` compares fresh body maps and returns added, removed or
  changed keys in deterministic order. It is the comparison primitive for
  future caching, not a workspace invalidation engine.
- Tests cover whitespace and declaration movement, overload insertion,
  removal and reordering, type/member renames, body edits, and incomplete
  declarations/bodies. TypeScript conformance fixtures remain the declaration
  reference.
- Reproduce the microbenchmark with
  `cargo bench -p tatzeroko-core --bench semantic -- --sample-size 10 --measurement-time 1 --warm-up-time 1`.
  On the pinned 1.100.1 toolchain and Apple Silicon host, the 300-byte,
  11-line `ContactController.cls` fixture measured declaration lowering from
  pre-extracted facts at about 395 ns and facts/tree plus body lowering at
  about 2.89 µs (10-sample Criterion run). An earlier same-session run of the
  body benchmark was about 3.52 µs before reusing one parse tree for facts and
  body extraction; Criterion reported an 18.3% improvement (`p < 0.05`).
  These are microbenchmark results on one small fixture, not corpus or
  end-to-end claims. `rust-objcopy` emitted a missing-`libLLVM.dylib` warning
  while stripping debug info, but the benchmark completed.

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

## Workspace-index evidence and limits

- `semantic_db::WorkspaceIndex` consumes an explicit project/package layout
  and host-fed Salesforce metadata facts; it does not read the workspace or
  fetch platform metadata.
- `resolve_type` is an initial source-type query. `ancestors` and
  `resolve_members` follow uniquely resolved source ancestors and retain
  nearest declarations by signature. `resolve_body_name` prefers visible
  locals, then accessible source members, then source types. `infer_expression_type`
  handles literals, declared locals/parameters, collection indexing, selected operators and
  conditionals, uniquely resolved source members (including inherited ones),
  overloads selected by arity and argument compatibility: exact matches win,
  definite subtype/category mismatches are excluded, and uncertain compatible
  candidates remain ambiguous. It also includes an explicit
  set of List, Set, Map and String method return types. This includes collection
  element/key/value propagation, Set removal's Boolean result, and nested
  Map/List access. Iterator call chaining is not yet verified. It does not yet handle
  broad generic substitution, custom platform APIs, or metadata-backed
  SObjects. (Host-fed object/field facts now support explicit field chains and
  field definitions; package/namespace visibility for metadata is still open.)
  `new` expressions infer a unique source type by its simple written
  name, and simple cast expressions preserve their explicitly written target
  type. Constructor overload/access validation and dotted/generic construction
  remain unsupported. Unresolved or ambiguous cases return no type; equal-best
  type candidates remain ambiguous.
- `definition_at` maps a body name to a local/parameter declaration or a unique
  source member/type declaration. Explicit instance-receiver fields and methods
  resolve through chained expressions; compatible known argument types select
  a unique source overload, while unresolved/ambiguous calls remain unknown.
  Source member access currently handles same top-level type, `public` within
  the declaring package, `protected` from indexed subclasses, and `global`;
  unsupported package/access cases remain unanswered. Offsets remain UTF-16
  code units. Simple and nested dotted source-type receivers resolve only
  static members; local shadowing takes precedence. `new Type()` navigates to
  the type declaration, matching TypeScript; constructor signature selection
  remains a separate query gap. Host-fed metadata fields resolve to their
  supplied declaration locations. This is a navigation primitive, not a
  complete LSP provider.

## Initial corpus differential

See [the 2026-12-17 architecture and performance checkpoint](rust-intelligence-engine-checkpoint-2026-12-17.md)
for the current parity inventory, equivalent-query measurements, limitations
and prioritized production-readiness recommendations.

`pnpm semantic:differential` runs TypeScript and the native Rust workspace over
the Apex source files in pinned NPSP, NebulaLogger, fflib-apex-common and
apex-recipes revisions. It samples up to 64 evenly spaced member-access
positions per Apex file and classifies source-definition answers. This run
covers 1,488 Apex files and 47,525 query positions:

| Corpus | Query positions | TypeScript unique | Exact Rust match | TypeScript-only | Different |
|---|---:|---:|---:|---:|---:|
| NPSP | 36,676 | 16,083 | 8,097 | 7,965 | 23 |
| NebulaLogger | 6,460 | 2,177 | 968 | 1,209 | 3 |
| fflib-apex-common | 1,021 | 342 | 138 | 204 | 0 |
| apex-recipes | 3,368 | 846 | 515 | 331 | 0 |

Among the 19,448 TypeScript-unique sampled answers, 9,718 match Rust exactly,
9,709 are unanswered by Rust, and 21 point to different locations. The report
also records 95 TypeScript-ambiguous positions; five receive a Rust answer.
Rust produced no answer where TypeScript produced none in this sample. A
shortened-member edit on 144 sampled call sites produced no answer from either
engine, then restored the original source before continuing. These are baseline
findings, not a parity claim: the harness presently models each
corpus as one Rust project, does not feed its SObject metadata, and samples only
member-access definitions. It does not yet compare SOQL, hovers, references,
completion, signature help or edits. Run the command again after implementing
those capabilities and inspect the report's mismatch examples before changing
resolution behavior.
- `references_at` groups references by the resolved local binding (including
  lexical shadowing), unique unqualified source member, or type identity. It
  includes declaration spans only when requested, and includes explicit
  receiver member uses when resolution is unique. Ambiguous symbols remain
  unknown. Search currently walks lowered body names across the indexed
  workspace; no result cache is retained.
- `signature_help_at` uses the shared source index to present accessible
  declared constructors and source method overloads at parsed calls. Node and
  WASM expose the same result shape and UTF-16 parameter label ranges.
  Selection currently falls back to the first overload with a parameter at the
  active position; argument-type-based preferred selection, field initializers,
  platform signatures and full malformed-edit coverage remain open.
- Body dependencies are conservative lexical identifier mentions, not resolved
  references. A declaration-name change invalidates bodies mentioning that
  name, including formerly missing names; a layout change invalidates every
  indexed body.
- `estimated_owned_capacity_breakdown` estimates retained capacity for body
  HIR, interned names, semantic identities, indexes and source positions.
  Syntax trees are temporary during lowering, source text stays with the host,
  and the index currently retains no query-result caches. It excludes allocator
  metadata, hash-table control bytes and process/runtime memory; it is not RSS.
- The initial expression/statement HIR and inference tests cover nested node
  structure, distinct UTF-16 ranges, literals, typed locals, operator
  precedence, inherited source members, overloads, generic `List<T>.get`,
  `String.length`, and unknown/ambiguous results. Similar reference cases exist
  in `packages/core/test/infer.test.ts`, but the TypeScript test runner was not
  available in this checkout during this round; the suite was inspected, not
  executed. Damaged-code confidence remains limited to the parser's existing
  recovery tests and conservative unknown behavior.
- Reproduce synthetic workspace measurements with
  `cargo bench -p tatzeroko-core --bench workspace -- --sample-size 10 --measurement-time 1 --warm-up-time 1`.
  The 500-file synthetic workload measured build at about 2.24 ms, a
  comment-only update at 2.43 µs, and a body-token edit at 3.75 µs on the pinned
  1.100.1 Apple Silicon host. These are single-session synthetic-workload
  measurements, not corpus or end-to-end claims. `rust-objcopy` reported the
  missing `libLLVM.dylib` while stripping debug info; the benchmark completed.
- The corpus harness is reproducible with
  `TATZEROKO_CORPORA=.corpora TATZEROKO_CORPUS=NPSP cargo bench -p tatzeroko-core --bench workspace_corpus -- --sample-size 10 --measurement-time 1 --warm-up-time 1`
  (or set `TATZEROKO_CORPORA` to the parent directory of the selected corpus).
  One run on the same host indexed 1,070 Apex files, 1,793 types and 12,869
  bodies. After compacting body spellings, the estimate is 83.93 MiB:
  body HIR 37.26 MiB, interned names 2.56 MiB, semantic identities 19.22 MiB,
  indexes 7.66 MiB, positions 17.21 MiB, syntax trees 0, cached results 0.
  Before compaction the same breakdown estimated 133.30 MiB, with body HIR
  alone at 86.62 MiB. Packing unique body spellings and replacing repeated
  token/name strings with body-local IDs reduced the estimate by 49.37 MiB
  (37%). On macOS, `heap` reported process-wide live malloc deltas of
  166,527,328 bytes before compaction and 97,969,296 bytes after; `ps` RSS
  deltas were 175,128,576 and 106,610,688 bytes. These are process-wide
  before/after-index deltas while the harness retains the loaded corpus texts,
  not index-only allocator totals or peak RSS. The apparent ~14–16 MiB gap
  above the logical capacity estimate includes hash-table allocator overhead
  and benchmark/runtime allocations; allocator and RSS deltas are not
  attributable byte-for-byte to index subsystems.

  The compact-only representation measured a 269.58 ms build median in the
  NPSP harness.
  Adding structured expression and statement HIR raised logical retained
  capacity to 103.99 MiB (HIR 49.64 MiB, positions 24.88 MiB; other categories
  unchanged) and measured process-wide allocator/RSS deltas of 120,167,632 and
  128,352,256 bytes. Compared with the 133.30 MiB pre-compaction estimate, the
  expanded HIR retains about 22.0% less logical capacity. It adds 20.06 MiB
  (23.9%) over the compact-only 83.93 MiB result. Its build median is 284.25 ms
  (about 5.4% above the compact-only 269.58 ms run).
  A first lowering implementation measured 296.59 ms; replacing per-body
  expression/statement parent hash maps with preorder stacks recovered about
  4.2%. These adjacent same-host samples are directional, not a stable
  cross-language comparison. Before the preorder-stack optimization, a full
  corpus run measured 604.96 µs for repeated type queries, 10.34 µs for an
  isolated position edit, 35.32 µs for a body edit, 10.86 µs for a declaration
  change, 702.72 µs for dependent-file invalidation, 12.02 ms for file removal,
  and 7.17 ms for 200 alternating edits. Criterion classified query, position
  edit and declaration-change results as within noise, and the body edit,
  invalidation, removal and sustained edits as slower. That run's build median
  was 296.59 ms; the stack optimization's 284.25 ms result is build-only.
  Sample declaration and removal invalidations were 1,086 and 558 bodies.
  These are one-session
  measurements, not before/after comparisons, and the retained-capacity
  estimate is not directly comparable to Experiment E's retained-memory
  measurements. `rust-objcopy` again reported its missing `libLLVM.dylib`;
  the benchmark completed.
