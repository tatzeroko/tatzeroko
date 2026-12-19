# Rust intelligence engine: architecture and performance checkpoint

**Date:** 2026-12-17  
**Status:** Experimental; TypeScript routing remains the production default.  
**Code revision measured:** `eb02e410e21b49ae28b28d22acafe441f10704f7`  
**Host:** macOS Apple Silicon, Node v24.22.1, Rust 1.100.1.

## Decision

The Rust engine has demonstrated a useful architectural separation and faster
warm source-definition queries on a deliberately narrow, answer-equivalent
workload. It has **not** demonstrated production readiness or a general
performance win. Cold index construction was slower in every measured corpus,
edit performance was mixed, and the query workload covers only sampled source
member definitions. Keep production routing unchanged.

Do not expand feature scope as a response to these results. Finish the current
signature-help milestone as partial, then prioritize correctness coverage,
measurement comparability, and existing subsystem gaps before proposing
adoption.

## Architecture assessment

The intended boundary is holding: `crates/tatzeroko-core` owns parsing,
position-free semantic state, project-aware resolution, metadata-fed facts,
and editor queries. Node-API and WASM crates convert values; TypeScript still
owns workspace access, file scheduling, editor/LSP integration and Salesforce
configuration. The Rust workspace has no file-system or network access and
does not write generated declarations into user workspaces. Production routing
is unchanged.

Rust is not yet a replacement for `packages/core/src/semantic/index.ts`. The
TypeScript workspace coordinates Apex, LWC, SObject/describe, named metadata,
links, schema snapshots, definitions, references, hovers, completion and
signature help. Rust currently has its strongest coverage in Apex declarations,
source resolution/inference, definitions and references; it also accepts
host-fed SObject facts and supports a partial SOQL path and initial source
signature help. LWC/template/module/label integration and completion candidates
are deferred or missing. Many Apex and metadata rules remain conservative or
unsupported; the detailed status and contracts are in
[`rust-semantic-parity.md`](rust-semantic-parity.md).

This is a coherent subsystem migration, not a second editor host. Continue
moving computation in bounded Rust subsystems; do not rewrite TypeScript
integration or switch routing to make the Rust implementation appear more
complete.

The declaration-signature reference slice subsequently raised the four-corpus
differential from 12,646 to 13,111 exact answers, reducing TypeScript-only
answers from 6,793 to 6,328 without fallback. The new type-reference position
storage is included in retained-capacity accounting.

Metadata now preserves explicit describe child relationships rather than
reconstructing them only from lookup fields. Their provenance is available to
SOQL definition/hover, and metadata updates prepare typed name/metadata
dependencies before invalidation even when no source edit has occurred.

The post-change integrated NPSP run indexed 1,070 files (14.4 MB) with no Rust
fallbacks. Native/WASM initialization measured 1,429/743 ms, semantic edits
59.2/188.5 ms, sustained-edit medians 0.046/0.080 ms, metadata updates
0.445/1.138 ms, and retained Rust capacity 174.7/137.0 MB. Peak RSS was
513.0/514.9 MB; duplicate TypeScript Apex indexing remains enabled, so these
are migration measurements rather than a claim of final host memory.

The equivalent four-corpus run also covered the smaller and multi-project
workloads:

| Corpus | Files | Init ms native/WASM | Semantic edit ms native/WASM | Sustained median ms native/WASM | Retained Rust MB native/WASM |
| --- | ---: | ---: | ---: | ---: | ---: |
| apex-recipes | 142 | 108/107 | 7.9/15.2 | 0.020/0.035 | 9.0/6.8 |
| fflib-apex-common | 31 | 21/36 | 9.7/20.8 | 0.203/0.446 | 8.2/6.3 |
| NebulaLogger | 245 | 837/837 | 388.8/713.2 | 0.010/0.015 | 53.1/40.8 |
| NPSP | 1,070 | 676/871 | 67.7/197.8 | 0.047/0.080 | 174.7/137.0 |

All eight runs selected their requested backend and reported zero Rust
fallbacks. Unsupported-request frequencies were reported separately rather
than treated as parity answers.

The platform catalog also gained conservative return typing for common
execution-context, governor-limit, request/transaction identity and
`EncodingUtil` calls. Core and native/WASM semantic-workspace tests cover the
new forms; no platform declaration or completion location is fabricated.

## Answer-verified benchmark

`scripts/rust-semantic-benchmark.mjs` times only source-definition positions
where the differential harness found exactly one TypeScript target and an
exact Rust target at the same file and UTF-16 offset. It checks all selected
answers before timing. The edit test prepends a comment to one selected file,
updates offsets, verifies the answer, and repeats the edit; the sustained test
alternates 200 times. It records five warm-query rounds, update latency,
retained Rust capacity, process RSS and `/usr/bin/time -l` peak RSS.

Run `pnpm semantic:differential` first, then for each corpus/engine:

```sh
/usr/bin/time -l -o artifacts/<corpus>-<engine>.time \
  node --expose-gc scripts/rust-semantic-benchmark.mjs <corpus> <typescript|native>
```

The pinned corpus revisions and Rust-exact subsets were:

| Corpus | Apex files | Equivalent definition queries |
|---|---:|---:|
| NPSP | 1,070 | 8,097 |
| NebulaLogger | 245 | 968 |
| fflib-apex-common | 31 | 138 |
| apex-recipes | 142 | 515 |

Single-session results (times in milliseconds except per-query/per-edit
microseconds; memory in MiB, rounded):

| Corpus | Engine | Cold index | Warm query µs | Position edit µs | 200 edits ms/edit | Retained Rust capacity | Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|
| NPSP | TypeScript | 176 | 46.7 | 59.3 | 0.0786 | — | 365 MiB |
| NPSP | Rust native | 297 | 17.5 | 39.4 | 0.0406 | 110 MiB | 283 MiB |
| NebulaLogger | TypeScript | 30.7 | 79.1 | 14.4 | 0.0208 | — | 181 MiB |
| NebulaLogger | Rust native | 74.6 | 23.1 | 6.9 | 0.0072 | 30 MiB | 129 MiB |
| fflib-apex-common | TypeScript | 9.6 | 61.6 | 197.8 | 0.1665 | — | 108 MiB |
| fflib-apex-common | Rust native | 10.8 | 18.2 | 162.8 | 0.1692 | 5 MiB | 76 MiB |
| apex-recipes | TypeScript | 10.7 | 23.1 | 27.3 | 0.0277 | — | 102 MiB |
| apex-recipes | Rust native | 12.1 | 8.3 | 15.8 | 0.0153 | 6 MiB | 80 MiB |

The benchmark JSON files are generated under ignored `artifacts/` and include
per-round timings, corpus revisions, source bytes, file counts and RSS snapshots.
Peak RSS comes from macOS `/usr/bin/time -l`; it includes Node, loaded source
text, runtime and query-result allocations, and is not index-only memory.
Retained capacity is a Rust-owned logical estimate that excludes allocator
metadata and process/runtime memory. The TypeScript side has no comparable
logical-capacity estimator.

### Interpretation and limits

- Rust warm queries were about 2.7–3.4x faster on these four selected subsets.
  This does not predict other query kinds or full-workspace request mixes.
- Rust cold-index timings were about 1.1–2.4x slower. In particular, the
  TypeScript scanner/model is built before the timed region, while constructing
  the Rust workspace and applying file updates is timed. Thus this is not a
  phase-equivalent cold-index comparison; it is a warning, not a definitive
  indexing ratio.
- Position-only and repeated-edit results improved on three corpora and were
  approximately even on fflib. They represent a comment-prefix edit to one
  file, not realistic typing, declaration changes, dependencies, file creation
  or removal.
- Rust process peak RSS was lower in all four runs, but includes host/runtime
  allocations and was collected in individual processes without repeated
  controlled trials. Treat it as directional. The logical Rust retained
  estimate is valuable for subsystem accounting, but not a direct TypeScript
  comparison.
- The query subset is a biased sample: only Rust-exact, TypeScript-unique
  member-access definitions. It excludes unresolved and mismatched answers,
  overload-heavy non-equivalent cases, metadata/SOQL, references, hover,
  completion, signature help, damaged input and platform behavior. It makes no
  statement about parity rate or overall editor performance.
- Corpora are each represented as a single Rust project in the current
  differential harness; the TypeScript workspace retains its scanned package
  model. Metadata snapshots/describes are not fed to this benchmark.
- Results are one run on one machine, not a stable benchmark distribution.

The separate NPSP Rust Criterion corpus run indexed 1,070 files, 1,793 types
and 12,869 bodies. It reported 109.98 MiB estimated owned capacity; process-wide
before/after-index allocator and RSS deltas were 126,814,992 and 135,462,912
bytes. Medians were 317.34 ms build, 631.28 µs repeated type queries, 10.247 µs
position edit, 37.114 µs body edit, 11.166 µs declaration change, 219.88 µs
dependent-file invalidation, 12.249 ms file removal and 7.425 ms for 200
alternating edits. Compared with Criterion's prior baseline, build regressed
significantly in that run, body edit and dependent invalidation improved, and
repeated query, position edit, declaration change, file removal and sustained
edits showed no statistically significant change. This is Rust-only evidence,
not a TypeScript comparison. `rust-objcopy` emitted a missing
`libLLVM.dylib` warning while stripping debug info; the bench completed.

## Integrated language-server benchmark

`scripts/language-server-benchmark.mjs` exercises the real
`createWorkspaceService` path in a fresh process for each backend. It records
scan, source-read, TypeScript-index, Rust-index and metadata phases; sampled
definitions, references, hover, completion and signature-help requests;
large-file, sustained, cross-package and metadata edits; lifecycle timing;
RSS/peak RSS; Rust-retained capacity; unsupported counts; binding time; and
whether Apex was indexed by both engines.

Run it with:

```sh
node scripts/language-server-benchmark.mjs <corpus> <typescript|native|wasm>
```

For OS peak RSS, wrap the same command with
`/usr/bin/time -l -o artifacts/<corpus>-<backend>.time`. The JSON
`memory.peakRssBytes` value is the in-process `resourceUsage` companion.

The measured runs used the pinned NPSP, NebulaLogger, fflib-apex-common and
apex-recipes corpora on the host above. Times are milliseconds; memory is
rounded MiB:

| Corpus | Backend | Init | Rust index | Warm requests | Sustained edit median | Peak RSS | Rust capacity | Unsupported |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| NPSP | TypeScript | 662 | 0 | 13.5 | 0.046 | 334 | — | 0 |
| NPSP | Native | 870 | 235 | 9.1 | 0.091 | 428 | 107 | 183 |
| NPSP | WASM | 1,028 | 389 | 14.9 | 0.132 | 439 | 95 | 183 |
| NebulaLogger | TypeScript | 210 | 0 | 4.7 | 0.018 | 186 | — | 0 |
| NebulaLogger | Native | 322 | 76 | 3.1 | 0.025 | 218 | 29 | 149 |
| NebulaLogger | WASM | 375 | 116 | 5.5 | 0.031 | 209 | 27 | 149 |
| fflib-apex-common | TypeScript | 15 | 0 | 12.6 | 0.199 | 111 | — | 0 |
| fflib-apex-common | Native | 27 | 10 | 9.0 | 0.403 | 103 | 5 | 185 |
| fflib-apex-common | WASM | 39 | 23 | 15.5 | 0.559 | 111 | 4 | 185 |
| apex-recipes | TypeScript | 105 | 0 | 4.6 | 0.026 | 119 | — | 0 |
| apex-recipes | Native | 96 | 12 | 2.3 | 0.052 | 121 | 5 | 173 |
| apex-recipes | WASM | 95 | 26 | 4.1 | 0.076 | 130 | 5 | 173 |

The initial batch-index boundary and deferred dependency graph construction
removed repeated per-file invalidation work from cold startup while preserving
`updateFile` invalidation: the first real incremental update builds the graph
before calculating affected bodies. NPSP native startup fell from
approximately 50.7 seconds to 0.87 seconds, and WASM from 81.8 seconds to
1.03 seconds in comparable reruns.

Native and WASM authored all sampled definitions in every corpus. References
were Rust-authored except for one unsupported fflib sample; hover, completion
and signature-help samples were mostly unsupported, with no TypeScript
fallback in Rust mode. Rust still duplicates Apex indexing with TypeScript;
production routing remains unchanged.

### Continuation: shared Apex facts across edits

The accepted initial-index slice now also exposes facts from the same Rust parse
for single-file updates. Rust returns the facts only when declarations change;
position-only and unchanged edits retain Rust ownership without serializing a
second facts payload. The language-server host still owns declaration
publication, LWC/module integration and TypeScript-plugin compatibility, but
does not re-extract Apex facts for Rust-selected initial batches or edits whose
declarations are unchanged. File additions, removals and workspace rescans use
the same batch/update/remove boundary.

The Rust-selected document path now rejects stale editor versions before they
can replace a newer unsaved overlay. Native and WASM integration tests compare
the returned facts and report from incremental updates, exercise additions and
malformed edits, and cover stale overlay rejection. The refreshed differential
run recorded:

| Corpus | Apex files | Queries | Exact | TypeScript-unique |
|---|---:|---:|---:|---:|
| NPSP | 1,070 | 36,676 | 10,686 | 16,083 |
| NebulaLogger | 245 | 6,460 | 1,083 | 2,177 |
| fflib-apex-common | 31 | 1,021 | 239 | 342 |
| apex-recipes | 142 | 3,368 | 638 | 846 |

On the NPSP integrated workload, the latest native/WASM runs had initialization
of 597/731 ms, warm request rounds of 8.6/12.0 ms, sustained-edit medians of
0.042/0.075 ms, unsupported frequency 0.409 for both, retained Rust capacity
of 154/121 MiB after semantic refinement, and in-process peak RSS of 501/508
MiB. No Rust fallback occurred. Position-only edits measured 2.1/5.0 ms; a
declaration-changing edit measured 59.8/187.2 ms. The earlier 3.2/5.7-second
spikes were full dependency construction, not fact transfer. Structural
dependency-key ordering and the reordered fast path removed that cost without
moving it into startup. A conservative name/metadata reverse graph is now
prepared once before the first semantic edit, then affected bodies are refined
exactly. This materially reduces first-edit latency, but retains more capacity
and can over-invalidate same-named bodies; precision and multi-file semantic
edits remain open.

## Production-readiness gaps

1. **Behavioral coverage:** sampled definitions are far from a full
   differential. Add deterministic operation-level comparisons for the
   supported subset, including malformed edits and fresh-index versus
   incrementally edited equivalence.
2. **Semantic parity:** complete and measure typed preferred overload selection,
   constructor contexts, access/static rules, platform signatures and
   metadata/SOQL precedence. Keep unsupported cases unanswered rather than
   guessing.
3. **Comparable performance:** align phase boundaries for scanning, model
   construction, indexing, query preparation and result conversion. Repeat
   runs; include declaration/body edits, dependency invalidation, removals,
   sustained multi-file editing and representative query mixes across all four
   corpora.
4. **Resource evidence:** measure peak and retained memory in isolated
   processes with comparable host inputs; account separately for source text,
   runtime, query results and engine-owned state. Continue lifecycle stress for
   native startup/teardown and WASM fallback.
5. **Reliability gates:** run damaged-input, failure, platform, lifecycle,
   resource and robustness suites from decision 9 before any routing proposal.
   Keep coexistence with Salesforce providers and the TypeScript fallback
   intact.

## Prioritized recommendations

1. Preserve the current narrow signature-help scope; record its partial
   contract. Do not add further editor features during this assessment.
2. Establish phase-equivalent cold-index measurements. Include workspace scan,
   package model/layout construction, Rust/TypeScript indexing and binding
   conversion explicitly, and report setup phases separately instead of
   comparing prebuilt TypeScript state with Rust construction.
3. Profile the cold-index and fflib edit outliers before considering structural
   optimization. Keep query, file-read, parsing/lowering, indexing and boundary
   conversion costs separately visible; do not optimize without repeatable
   evidence.
4. Expand semantic parity against the real package layouts and metadata inputs.
   Classify exact, missing, ambiguous and differing answers; prioritize
   source-call/access behavior, metadata/SOQL and supported signature help.
   Keep unsupported platform and malformed cases conservative until fixtures
   exist.
5. Test dependency-aware invalidation: compare incremental results with fresh
   workspace rebuilds after declaration, body, dependency-layout, metadata,
   file-addition and file-removal changes. Measure invalidation breadth and
   latency as part of the same workloads.
6. Measure process RSS snapshots and peak RSS in separate, comparable
   processes, while reporting Rust-owned retained capacity separately. Include
   realistic source loading, warm queries and sustained multi-file editing;
   account for runtime, source text and result allocations rather than calling
   process RSS index memory.
7. Reassess production adoption only after the decision 9 subsystem gates pass;
   keep all routing changes in a separate reviewed decision.

## Related material

- [Parity matrix and implementation order](rust-semantic-parity.md)
- [Roadmap and existing Rust-only measurements](rust-intelligence-engine.md)
- [Decision 9: Rust-first engine and adoption gates](decisions/0009-rust-first-engine.md)
- `scripts/rust-semantic-differential.mjs`
- `scripts/rust-semantic-benchmark.mjs`
