# Rust incremental lowering architecture research

## Scope

This round investigated how to carry parser edit provenance into semantic
lowering without rediscovering every body in a file. It also compared the
current TypeScript and Rust edit-to-query workloads and tested the smallest
safe parser-side prototype.

No production routing or semantic reuse policy changed in this round.

## Tatzeroko findings

The existing parser already performs a conservative block-local reparse:

- `crates/tatzeroko-core/src/syntax/incremental.rs::enclosing_block` accepts
  only edits strictly inside a block, excluding its braces.
- `splice_block` rejects an unclosed old block, a missing new closing brace,
  parser recovery expecting `}`, and excessive nesting.
- The splice rebuilds the arena arrays and shifts later node/token indices.
- `Reparse` previously exposed only `Block { tokens }` or `Full`.

Consequently, `NodeId`, token indices and byte offsets are version-local
coordinates, not reusable identities. The semantic layer already has the
right position-independent shape: `TypeKey`, `MemberKey` and `BodyKey` are
separate from `DeclarationPositions` and `BodyPositions`. The missing seam was
the precise syntax change that selects which semantic region needs work.

The new parser-only `incremental::edit_with_delta` prototype returns:

```rust
pub struct SyntaxDelta {
    pub old_range: (u32, u32),
    pub new_range: (u32, u32),
    pub reparsed_tokens: usize,
    pub full_reparse: bool,
}
```

For a block reparse, the ranges cover the complete replaced block. For every
fallback, the ranges cover the complete old and new documents and
`full_reparse` is true. The existing `edit` API delegates to it unchanged.
This prototype assigns no persistent node identity and makes no semantic
reuse decision.

The first regression test proves block provenance and full fallback while
retaining the existing fresh-tree equivalence checks. It is intentionally
smaller than a semantic integration: semantic lowering still uses
`lower_file_with_facts` and therefore still performs full lowering.

## Architecture comparison

### rust-analyzer and Rowan

rust-analyzer first attempts a safe token replacement and otherwise reparses
the nearest suitable brace-delimited subtree, falling back when token or brace
invariants fail:

<https://github.com/rust-lang/rust-analyzer/blob/master/crates/syntax/src/parsing/reparsing.rs>

Rowan's immutable green nodes store structure and text width; red nodes add
parent and position context. Structural equality does not identify equal
occurrences:

- <https://rust-analyzer.github.io/book/contributing/syntax.html>
- <https://github.com/rust-lang/rowan/blob/master/src/green/node.rs>

This supports retaining position-free structure, but does not provide durable
declaration identity after insertion or movement.

### Tree-sitter

Tree-sitter makes old/new edit coordinates explicit with `TSInputEdit`, edits
the old tree before reparsing, shares unchanged structure, and can report
conservative changed ranges:

<https://tree-sitter.github.io/tree-sitter/using-parsers/3-advanced-parsing.html>

Its node handles still require edit maintenance and are not semantic IDs:

<https://github.com/tree-sitter/tree-sitter/blob/master/lib/include/tree_sitter/api.h>

The applicable lesson is exact edit provenance, not adoption of node handles as
stable symbols.

### Salsa

Salsa records revisions and query dependencies, checks changed inputs lazily,
and can reuse a downstream result when recomputation reaches the same value.
Durability avoids traversing queries that depend only on stable inputs:

- <https://salsa-rs.github.io/salsa/reference/algorithm.html>
- <https://rust-analyzer.github.io/blog/2023/07/24/durable-incrementality.html>

This complements syntax deltas but does not replace them. Introducing a query
framework remains a separate architectural decision.

### Roslyn

Roslyn's green/red split separates immutable structure from position-bearing
views. `SyntaxTree.WithChangedText` computes text-change ranges and reparses
against the old tree, reusing syntax data for minor edits:

- <https://github.com/dotnet/roslyn/blob/main/src/Compilers/CSharp/Portable/Syntax/CSharpSyntaxTree.cs>
- <https://github.com/dotnet/roslyn/blob/main/src/Compilers/Core/Portable/Syntax/GreenNode.cs>

The closest Tatzeroko equivalent is to keep HIR and declaration identity
position-free and regenerate position projections after every accepted edit.

## TypeScript versus Rust

The complete service benchmark runs workspace indexing, representative
definitions, hovers, completions, references and signatures, warm queries,
large and semantic edits, 40 sustained edits, cross-package edits, metadata
updates, and close/reopen lifecycle operations. It is not an isolated edit
microbenchmark.

Current five-round medians from `scripts/rust-semantic-performance.mjs`:

| Corpus | Backend | Index ms | Semantic edit ms | Restored edit ms | Sustained edit ms |
|---|---:|---:|---:|---:|---:|
| NPSP | TypeScript | 491 | 1.29 | 3.71 | 0.042 |
| NPSP | Rust native | 614 | 19.48 | 7.70 | 0.057 |
| NPSP | Rust WASM | 836 | 33.30 | 10.15 | 0.101 |
| NebulaLogger | TypeScript | 172 | 6.77 | 6.85 | 0.016 |
| NebulaLogger | Rust native | 251 | 41.78 | 37.82 | 0.011 |
| NebulaLogger | Rust WASM | 275 | 83.29 | 78.99 | 0.018 |
| fflib-apex-common | TypeScript | 16 | 0.82 | 0.64 | 0.200 |
| fflib-apex-common | Rust native | 19 | 2.31 | 1.64 | 0.262 |
| fflib-apex-common | Rust WASM | 42 | 4.70 | 2.87 | 0.628 |
| apex-recipes | TypeScript | 43 | 0.34 | 0.38 | 0.027 |
| apex-recipes | Rust native | 77 | 2.04 | 1.24 | 0.027 |
| apex-recipes | Rust WASM | 79 | 4.52 | 2.25 | 0.050 |

These runs show the current tradeoff, not a backend selection decision:

- TypeScript does less semantic work per edit and has lower edit latency.
- Rust retains richer HIR and typed reverse dependencies, so it can avoid
  invalidating unrelated consumers and has stronger warm-query results in
  some workloads.
- Rust's first semantic edit includes deferred dependency preparation.
- Rust still lowers the complete file before its invalidation graph can help.
- The benchmark's whole-text replacement does not exercise the range-edit
  parser path, so syntax-delta benefits are not measured yet.

The TypeScript semantic index tokenizes and extracts facts for complete text
updates (`packages/core/src/index/apex-index.ts`). The open-document facts
store can reparse one block for syntax requests, but that provenance is not
passed into the semantic index. Rust instead retains declarations, body HIR,
positions, names and typed dependency edges, but `WorkspaceIndex::update_file`
still calls `lower_file` for the complete file.

## Recommended next prototype

The next prototype should be edit-event-driven:

```text
UTF-16 range edit
  -> Document::change
  -> SyntaxDelta
  -> locate the enclosing body from prior body ranges
  -> lower only that body
  -> translate/regenerate positions for unaffected bodies
  -> existing replace_file dependency invalidation
```

It must initially accept only an edit strictly inside one existing
method/constructor body and only when `SyntaxDelta` is block-local. Any header,
brace, declaration, recovery, whole-text, multi-region or uncertain edit must
fall back to the current full lowering path.

The prototype must compare against a fresh rebuild for every edit and require
equivalence of syntax diagnostics, declarations, HIR, positions, query
answers, dependency edges and invalidation sets. It must not match by
`NodeId`, offset, name alone, or overload ordinal without proving the owner
identity. Declaration insertion, overload reordering, movement, malformed
syntax, comments/strings/SOQL boundaries, Unicode UTF-16 offsets, CRLF and
open/update/close churn are explicit gates.

The parser-side `SyntaxDelta` batch is accepted as a prerequisite seam. No
semantic lowering change is accepted until an isolated delta-aware lowering
prototype demonstrates actual work eliminated and wins on native and WASM
complete edit-to-query distributions without violating those gates.

## Prototype batch 1: ordinary body edits

The first implementation batch is deliberately experimental and is not wired
into language-server routing. It adds:

- a UTF-16 range to `BodyPositions`;
- a range-ordered body index, so selecting the affected body does not scan all
  body candidates;
- `lower_bodies_with_syntax_delta`, which accepts only one block-local edit
  inside an existing method or constructor whose declaration items are exactly
  unchanged;
- `WorkspaceIndex::update_file_with_syntax_delta`;
- matching native/WASM binding methods and reuse counters.

The selected body is lowered once. Other bodies retain their `Arc<BodyHir>` and
position tables. Signature, malformed, full-reparse, initializer, accessor,
trigger and uncertain edits use the existing full-lowering path. Dependency
preparation and invalidation remain owned by `replace_file`; the prototype does
not bypass that graph.

Core evidence:

- 171 Rust tests pass, including fresh/incremental body-HIR equivalence and
  signature/malformed fallback tests.
- A two-method body edit reports `loweredBodies = 1` and
  `reusedBodies = 1`.
- Representative binding probes report `570/571` reused bodies in
  NebulaLogger, `28/29` in fflib-apex-common, and `2/3` in apex-recipes.
- Native and WASM return the same reuse counts and semantic scope.

These probes establish eliminated body lowering, but are not yet a complete
edit-to-query win: declaration/facts extraction and dependency preparation
still run, and the host language server does not yet pass editor provenance
through this experimental API. The next gate is a controlled five-round direct
semantic-workspace benchmark with a real delta manifest, fresh-workspace query
equivalence, and retained-capacity/RSS measurements before any host integration.

## Prototype batch 2: declaration reuse

For a valid delta already proven to be inside one existing method or
constructor, the declaration envelope is outside the changed region. The
prototype now reuses the previous declaration items and positions directly
instead of extracting facts and lowering declarations again. This remains
conservative because the same method only accepts exact block-local
provenance; signature edits cannot enter this path.

On a repeated NebulaLogger probe after the one-time dependency graph
preparation, native update calls were approximately **0.061/0.035 ms** and WASM
calls **0.102/0.072 ms** for successive body edits, with one body lowered and
one body reused in the two-body probe. The first call remained dominated by
deferred dependency preparation (**3.64 ms native**). These are direct
semantic-workspace probes, not the complete language-server workload, so they
establish the eliminated declaration work and sustained-edit direction but not
final production latency.

## Experimental language-server integration

The experimental Rust semantic backend now receives parser provenance from the
same `ApexDocuments` store that applies editor edits. A single ranged edit that
successfully block-reparses can select delta lowering; full replacements,
multi-change notifications, stale/refused changes, malformed reparses and
uncertain edits use the ordinary full Rust update. TypeScript remains the
production default and the TypeScript 7 overlay is unchanged.

The integration deliberately rejects width-changing delta ranges for now.
Reused HIR position tables are absolute UTF-16 offsets, so insertion,
deletion, newline and other width-changing edits must not reuse stale later
positions. Same-width body replacements are eligible; position shifting is a
separate experiment.

Selection and work are observable through `DocumentChange.syntaxDelta` and the
semantic report's `reusedBodies`, `loweredBodies`, `deltaMicros`, and existing
phase timings. Native and WASM expose the same shape. This batch does not yet
claim a complete end-to-end latency win; isolated-process corpus benchmarks
remain the acceptance gate.
