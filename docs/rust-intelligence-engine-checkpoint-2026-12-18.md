# Rust intelligence engine checkpoint: 2026-12-18

## Scope completed since the previous checkpoint

- Host-fed metadata now carries explicit child relationships and their source
  provenance through the Rust, Node and WASM contracts.
- Metadata updates prepare conservative typed name/metadata dependencies before
  invalidation, including updates that arrive before a source edit.
- SOQL child-relationship subqueries resolve field completion through the same
  relationship and field resolver used by definition and hover.
- The reviewed platform catalog now includes common execution-context,
  governor-limit, request/transaction identity and `EncodingUtil` return types.
- Production routing remains unchanged; TypeScript remains the default and no
  Rust fallback is counted as a parity answer.

## Semantic differential

The refreshed four-corpus source-definition differential contains **47,525
queries**:

| Result | Count |
| --- | ---: |
| Exact | 13,111 |
| TypeScript-only | 6,328 |
| Rust-only | 2 |
| Differing | 14 |
| TypeScript-ambiguous | 95 |
| Both unresolved | 27,980 |

Remaining classified root causes:

| Root cause | Count |
| --- | ---: |
| Nested type, enum or static syntax | 3,268 |
| Platform or metadata | 2,844 |
| Receiver inference or scope | 229 |
| Source member or inheritance | 1 |

The operation differential passes for both native and WASM across overload and
inherited-member definitions/references, signature help, SOQL completion,
SOQL hover and metadata definitions.

## Equivalent integrated performance

Measurements are one-host, same-process-shape benchmark runs over the pinned
corpora. `Init` is initialization, `Semantic edit` is the declaration-changing
edit, `Sustained` is the median of 40 edits, and `Peak RSS` is process peak
resident memory. Rust runs still retain the TypeScript Apex index, so their
memory is not an authoritative-host projection.

| Corpus | Backend | Init ms | Semantic edit ms | Sustained ms | Indexed RSS MB | Peak RSS MB | Rust retained MB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| apex-recipes | TypeScript | 69 | 0.34 | 0.026 | 98 | 123 | — |
| apex-recipes | Native | 108 | 7.9 | 0.020 | 101 | 109 | 9.0 |
| apex-recipes | WASM | 107 | 15.2 | 0.035 | 115 | 123 | 6.8 |
| fflib-apex-common | TypeScript | 16 | 1.0 | 0.231 | 95 | 118 | — |
| fflib-apex-common | Native | 21 | 9.7 | 0.203 | 96 | 109 | 8.2 |
| fflib-apex-common | WASM | 36 | 20.8 | 0.446 | 111 | 124 | 6.3 |
| NebulaLogger | TypeScript | 502 | 7.0 | 0.017 | 139 | 193 | — |
| NebulaLogger | Native | 837 | 388.8 | 0.010 | 171 | 234 | 53.1 |
| NebulaLogger | WASM | 837 | 713.2 | 0.015 | 175 | 226 | 40.8 |
| NPSP | TypeScript | 1,237 | 1.2 | 0.041 | 297 | 357 | — |
| NPSP | Native | 676 | 67.7 | 0.047 | 414 | 513 | 174.7 |
| NPSP | WASM | 871 | 197.8 | 0.080 | 406 | 488 | 137.0 |

Native and WASM selected their requested backend in all runs and reported zero
Rust fallbacks. Rust unsupported-request frequencies were 0.33–0.41 in this
fixed request sample; those requests remain explicitly unsupported rather than
being silently answered by TypeScript.

These measurements show warm-edit parity is close on small corpora, while
declaration-changing edits and retained memory remain the principal migration
costs. The NPSP Rust run also demonstrates the existing conservative graph
tradeoff: useful semantic invalidation with substantial retained capacity.

## Remaining duplicated semantic structures

1. **Apex declarations and body indexes:** `packages/core/src/index/apex-index.ts`
   and its semantic resolver remain active for TypeScript mode, fallback,
   generated declarations, TS7, LWC adapters, source maps and existing tests.
   Rust indexes the same Apex files in the experimental workspace.
2. **Semantic queries:** TypeScript resolution, inference, references,
   completion, hover, SOQL and signature-help implementations remain the
   reference/fallback path while Rust supports only its explicit subset.
3. **Metadata:** `SObjectIndex` retains project metadata, source metadata,
   describe snapshots, generated typing inputs and LWC-facing views; Rust
   retains the host-fed subset needed for Apex/SOQL queries.
4. **Facts and overlays:** TypeScript owns filesystem scanning, open-document
   state, source maps, scheduling and LSP integration; Rust retains parsed
   semantic facts and its own incremental document/index state.
5. **Cross-language indexes:** LWC, named-resource and link indexes remain
   TypeScript-owned and are intentionally not duplicated in Rust yet.

No structure is removable safely until its TS7, generated-declaration, LWC,
source-map and fallback consumers are individually covered.

## Requirements before Rust becomes authoritative

- Reduce and classify the 6,328 TypeScript-only answers and 14 differences,
  prioritizing nested/static syntax, platform/metadata and receiver/scope.
- Complete supported constructor contexts, field-initializer calls,
  access/static rules, overload conversions and malformed/incomplete edits.
- Extend SOQL binds, polymorphic paths, metadata precedence and
  project/namespace visibility conservatively; unresolved or ambiguous facts
  must remain unknown.
- Add fresh-vs-incremental equivalence for source, metadata, additions,
  removals and malformed edits across native and WASM.
- Extend operation and corpus differentials to the adopted metadata/SOQL/editor
  workloads, rather than relying only on sampled source definitions.
- Identify one removable TypeScript semantic structure and prove that generated
  declarations, TS7, LWC, source maps and fallback behavior do not depend on it.
- Establish repeatable performance budgets for startup, first semantic edit,
  sustained edits, RSS, retained capacity and binding transfer.

## Outstanding production-readiness acceptance criteria

- Decision 9 reliability gates pass on every supported native/WASM platform,
  including lifecycle, stale updates, additions/removals and recovery.
- Native and WASM behavior is equivalent for every Rust-adopted capability,
  including failure and unsupported cases.
- No silent TypeScript fallback occurs in Rust-selected parity measurements;
  unsupported operations are observable and bounded.
- Cross-platform packaged-editor sessions, malformed edits, cancellation and
  workspace changes are covered.
- Memory ownership is explicit, retained capacities are bounded, and the
  duplicate Apex index is either removed or justified by measured consumers.
- Production routing remains unchanged until the above evidence is reviewed;
  this checkpoint authorizes no release, merge or default-backend change.
