# Rust semantic performance experiment backlog

Status: active; production routing remains TypeScript.

## Baseline contract

Every experiment uses:

- a fresh process per trial;
- the same pinned corpus revision and request/edit manifest;
- TypeScript, native and WASM backends;
- at least five trials after one discarded warm-up trial;
- median, minimum, maximum and every raw value;
- correctness comparison with a fresh Rust workspace and the TypeScript
  reference;
- indexed RSS, OS peak RSS, Rust retained capacity and dependency statistics.

Run repeated integrated measurements with:

```sh
node scripts/rust-semantic-performance.mjs NPSP native 5
node scripts/rust-semantic-performance.mjs NebulaLogger native 5
node scripts/rust-semantic-performance.mjs NPSP wasm 5
node scripts/rust-semantic-performance.mjs NebulaLogger wasm 5
```

The existing `scripts/language-server-benchmark.mjs` remains the workload
definition. The wrapper records distributions in `artifacts/performance/`.

### Current three-trial baseline

These runs were made from the current working tree on macOS arm64. They are
fresh-process trials, but not an OS `/usr/bin/time -l` run; `peakRssBytes` is
the in-process companion measurement.

| Corpus | Backend | Semantic edit median | Peak RSS median | Retained Rust capacity median |
|---|---|---:|---:|---:|
| NPSP | TypeScript | 1.32 ms | 345.8 MiB | — |
| NPSP | native | 69.70 ms | 506.3 MiB | 171.9 MiB |
| NPSP | WASM | 146.01 ms | 474.4 MiB | 134.6 MiB |
| NebulaLogger | TypeScript | 6.64 ms | 187.6 MiB | — |
| NebulaLogger | native | 434.86 ms | 213.9 MiB | 52.3 MiB |
| NebulaLogger | WASM | 795.11 ms | 205.4 MiB | 40.1 MiB |

The current baseline confirms the P0 priority: native and WASM semantic edit
cost remains materially above TypeScript, especially on NebulaLogger. These
measurements are evidence for investigation, not an optimization acceptance.
The repository has no local `v0.3.2` tag or release worktree, so a direct
released-v0.3.2 comparison is not claimed; it remains a required follow-up
using the same harness and corpus revision.

### Refreshed integrated matrix

After the E3/E4 changes, the integrated benchmark produced this current
one-process-per-cell snapshot. Native uses the accepted four-worker pool and
the threshold-32 body-lowering default; this table is a refreshed matrix, not
a replacement for five-trial acceptance evidence.

| Corpus | Backend | Initialize | Edit-to-query | Peak RSS | Retained Rust capacity |
|---|---|---:|---:|---:|---:|
| NPSP | TypeScript | 635.0 ms | 20.64 ms | 341.9 MiB | — |
| NPSP | native | 595.4 ms | 45.96 ms | 459.3 MiB | 143.6 MiB |
| NPSP | WASM | 930.3 ms | 83.00 ms | 487.6 MiB | 119.8 MiB |
| NebulaLogger | TypeScript | 178.3 ms | 12.31 ms | 184.6 MiB | — |
| NebulaLogger | native | 152.8 ms | 22.10 ms | 205.8 MiB | 37.1 MiB |
| NebulaLogger | WASM | 215.8 ms | 39.91 ms | 196.6 MiB | 31.8 MiB |
| fflib-apex-common | TypeScript | 16.6 ms | 1.01 ms | 112.8 MiB | — |
| fflib-apex-common | native | 9.8 ms | 2.71 ms | 101.8 MiB | 7.0 MiB |
| fflib-apex-common | WASM | 30.9 ms | 3.95 ms | 114.7 MiB | 5.6 MiB |
| apex-recipes | TypeScript | 40.1 ms | 1.27 ms | 121.3 MiB | — |
| apex-recipes | native | 32.1 ms | 2.67 ms | 103.7 MiB | 7.2 MiB |
| apex-recipes | WASM | 51.8 ms | 4.23 ms | 117.3 MiB | 5.9 MiB |

## Prioritized experiments

| Priority | Hypothesis | Measurement | Correctness constraint | Decision |
|---|---|---|---|---|
| P0 | Declaration-changing edits spend most time in invalidation or projection, not parsing | Phase timings, affected bodies, dependency traversals, host declaration publish time | Incremental answers equal a fresh Rust workspace and TypeScript reference | Open |
| P0 | `replace_file` retains or clones more data than required | Allocation profile, retained-capacity breakdown before/after, clone counts | No change to identity, invalidation breadth or source positions | Remove only measured clones |
| P0 | NebulaLogger’s edit cost comes from broader dependency fan-out than NPSP | Affected-body distribution, reverse-edge counts, dependency traversal counts per edit | Same invalidated answers as fresh recomputation | Open |
| P1 | Recomputing only affected bodies can avoid full declaration projection | Separate Rust update, declaration projection, serialization and host-update timers | Byte-identical declarations/source maps | Open |
| P1 | Stable compact IDs reduce repeated `BodyKey`/`TypeKey` storage | Heap breakdown and RSS after an isolated ID experiment | Native/WASM conformance and memory-safe disposal | Open |
| P1 | Lazy dependency construction is beneficial after the first edit | Cold index, first edit, sustained edits and retained capacity | Fresh/incremental equivalence and bounded latency | Open |
| P2 | Parallel independent indexing improves large cold starts | Rayon experiment with controlled worker counts | Deterministic ordering and identical answers | Do not attempt before P0 |
| P2 | Binding serialization is material in warm queries and edits | Binding-side timers and payload sizes | Node/WASM answer equality | Open |
| P3 | SIMD or cache-layout changes matter | CPU profile and cache-miss evidence | No unsafe implementation without a measured win | Deferred |
| P3 | Long-lived open/close cycles retain capacity | Repeated lifecycle RSS/capacity series | No stale documents, facts or threads | Open |

## Completed experiment: preserve unchanged dependency edges

**Hypothesis:** replacing a file need not recompute dependencies for bodies
whose lowered HIR and identity are unchanged. The previous implementation
removed the old file's reverse edges, stored the replacement, then refreshed
every body in that file. This was especially expensive for NebulaLogger's
681,742-byte file.

**Baseline:** five fresh-process integrated trials measured median semantic edits
of **79.74 ms native / 155.54 ms WASM for NPSP** and
**439.40 ms native / 788.18 ms WASM for NebulaLogger**. Direct profiling showed
Nebula's dependency refresh dominating the semantic edit despite only one
invalidated body.

**Implementation:** unchanged body dependency vectors are transferred across
file replacement and their reverse memberships are restored. Only changed,
new or invalidated bodies enter dependency refresh. No query result cache,
parallelism or new storage representation was introduced.

**After five fresh-process trials:**

| Corpus | Backend | Semantic edit before | Semantic edit after | Peak RSS after | Decision |
|---|---|---:|---:|---:|---|
| NPSP | native | 79.74 ms | 53.12 ms | 478.0 MiB | Keep |
| NPSP | WASM | 155.54 ms | 131.84 ms | 448.4 MiB | Keep |
| NebulaLogger | native | 439.40 ms | 41.25 ms | 197.6 MiB | Keep |
| NebulaLogger | WASM | 788.18 ms | 65.70 ms | 203.6 MiB | Keep |

The improvement is approximately **90.6% native / 91.7% WASM** for the
NebulaLogger workload and **33.4% native / 15.2% WASM** for NPSP. The
preserved-edge path passed Rust fresh/incremental tests, native/WASM edit
differentials and conformance. The exact phase timers are native-only because
the core crate deliberately does not use a wall-clock API on `wasm32`; the
integrated edit distributions remain valid for both backends.

## Completed experiment: intern metadata dependency keys

**Hypothesis:** dependency preparation spends avoidable time cloning and
normalizing metadata names into every body edge. Metadata names already belong
to the workspace name interner, so metadata reverse edges can use `NameId`
instead of an owned `String`.

**Implementation:** changed `DependencyKey::Metadata(String)` to
`DependencyKey::Metadata(NameId)`, using the existing interner for both edge
construction and invalidation. The external metadata snapshot and query
contracts are unchanged.

**After five fresh-process trials:**

| Corpus | Backend | Semantic edit | Dependency preparation | Retained Rust capacity | Decision |
|---|---|---:|---:|---:|---|
| NPSP | native | 38.11 ms | 35.36 ms | 171.2 MiB | Keep |
| NPSP | WASM | 89.75 ms | not timed on wasm32 | 134.0 MiB | Keep |
| NebulaLogger | native | 35.89 ms | 8.82 ms | 44.6 MiB | Keep |
| NebulaLogger | WASM | 57.98 ms | not timed on wasm32 | 35.7 MiB | Keep |

Compared with the preserved-edge batch, NPSP improved from **53.12 → 38.11
ms native** and **131.84 → 89.75 ms WASM**. NebulaLogger improved from
**41.25 → 35.89 ms native** and **65.70 → 57.98 ms WASM**. Retained Rust
capacity also fell by approximately 0.7 MiB for NPSP native and 7.7 MiB for
NebulaLogger native. Native/WASM differential checks, conformance, language
server tests and lifecycle stress passed.

## Next experiment

The remaining NPSP cost is dependency preparation and high-fanout invalidation.
The metadata-key experiment reduced preparation but did not eliminate it.
Instrument the high-fanout path next. Do not start Rayon, SIMD or an arena
rewrite until repeated profiles show that algorithmic work is no longer the
dominant cost.

## Rejected experiment: eagerly install conservative edges during indexing

**Hypothesis:** building conservative name and metadata reverse edges while
initial files are stored would avoid the first-edit preparation pass.

**Result:** rejected. The existing contract intentionally defers dependency
construction for split initial batches and position-only edits. The experiment
caused `position_only_edit_does_not_construct_deferred_dependencies` and
`split_initial_batches_defer_dependencies_until_a_semantic_edit` to fail.
Keeping the lazy lifecycle is more important than moving approximately 45 ms
from the first edit into indexing. No code from this experiment was retained.

## Rejected experiment: incrementally maintained conservative postings

The corrected syntax-delta benchmark measured NPSP's deferred preparation at
about 18 ms while constructing roughly 14,760 body postings and 451,022
duplicated name/metadata edges. A bounded prototype now maintains one
conservative `NameId -> BodyId` posting map during file storage and removal.
The first mutation after deferred indexing or a layout change consults those
postings; exact typed/member dependencies resume after that update.

The prototype did not parallelize or compact the map. It removed the global
first-edit construction pass without changing the exact refresh boundary, but
was not retained because its conservative invalidation set was too broad.

### Rejected result

The first four-corpus A/B run reduced NPSP native first-edit median from
approximately 21.95 ms to 13.96 ms and reduced preparation to approximately
0.003 ms. It was rejected because NebulaLogger's first edit rose from roughly
44 ms to 397 ms: conservative postings invalidated and refreshed 616 bodies.
Eliminating global preparation alone is insufficient; a future design must
preserve exact refresh breadth rather than only conservative reachability.

## Accepted experiment: partial dependency coverage for body-only edits

A pure body-HIR edit cannot change another body's declaration resolution. The
workspace now skips global dependency preparation for that case, refreshes
only the changed body's exact dependencies, and records a `Partial` dependency
state. The next declaration or metadata mutation prepares the full graph
before invalidation; layout changes force preparation as well.

The integrated host sequence initially called `set_layout` before loading any
files, which left the empty workspace in `LayoutDirty` and made its first
body-only edit pay global preparation. The core now preserves `Deferred` when
an empty deferred workspace receives its initial layout. Populated layout
changes still become `LayoutDirty`, so declaration, metadata, visibility and
cross-project invalidation remain conservative. The focused regression tests
prove both paths.

The follow-up sequence tests cover body edits followed by provider declaration
changes, metadata updates, layout visibility add/remove, cross-project
changes, and `index_files` replacement. Conservative preparation may
over-invalidate on the first declaration edit after a partial graph because it
installs name edges; the affected body is then refreshed with exact edges, and
the next unrelated declaration edit no longer invalidates it. Fresh workspace
resolution remains equivalent in each sequence.

## 2026-12-20 checkpoint research

The canonical integrated matrix now records explicit first body-only edits,
structural edits, edit-to-query totals, interpolated p95, standard deviation,
dependency phases, reuse counts, warm-query batches, retained capacity and
process peak RSS. The remaining measured NPSP native first semantic edit cost
is dominated by deferred dependency preparation: approximately 14.2 ms to
visit 14,760 bodies and install 451,022 conservative edges; lowering is about
1.3 ms and invalidation is below 0.2 ms. NebulaLogger remains more lowering
bound after structural reuse.

The next evidence gate is allocation/phase attribution inside
`initialize_name_dependencies`: body-name cloning, per-body edge construction,
sort/deduplication and reverse-set insertion. Compact posting storage is a
conditional follow-up requiring memory, cache and mutation measurements.
References are a separate query-side candidate because sampled reference
requests dominate the warm request batch on NPSP.

Rayon remains a cold-indexing experiment only after this attribution, with
determinism, merge overhead, RSS and worker-count measurements. SIMD, new
arenas and PGO remain deferred: no current profile identifies a byte-scanning
or release-code hot loop, and release already uses LTO with one codegen unit.

## Accepted experiment: subsystem retained-capacity attribution

The existing core capacity accounting is exposed through both native and WASM
bindings and recorded by the integrated benchmark only when
`TATZEROKO_RUST_MEMORY_BREAKDOWN=1` is enabled. Normal language-server status
requests do not walk every retained collection.

The four-corpus native/WASM matrix is summarized in
`artifacts/performance/rust-memory-breakdown-2026-12-20.json`. NPSP native's
153.1 MiB logical retained capacity is attributed as:

| Subsystem | Bytes | Share |
|---|---:|---:|
| Body HIR | 57,553,262 | 37.6% |
| Source positions | 40,790,866 | 26.6% |
| Semantic identities | 24,638,363 | 16.1% |
| Dependencies | 16,176,240 | 10.6% |
| Interned names | 9,640,237 | 6.3% |
| Index containers | 4,299,746 | 2.8% |

Syntax trees, metadata and cached results are zero in this estimate. The
accounting excludes allocator metadata, hash-table control bytes, temporary
allocations and the Node/WASM runtime, so it distinguishes logical retained
capacity from process RSS but does not claim to explain all of the roughly
455 MiB native peak RSS. Body HIR and source positions are the first storage
targets; dependency postings are smaller and remain semantically sensitive.

## Accepted experiment: edit-to-query phase attribution

The integrated benchmark now separates the synchronous edit call, idle
completion, and query call for first-body and declaration edits. The five-trial
matrix is summarized in
`artifacts/performance/rust-edit-phase-attribution-2026-12-20.json`.

The native results identify different next seams:

| Corpus | Edit-to-query | Idle | Query call | Largest Rust phase |
|---|---:|---:|---:|---|
| NPSP | 45.97 ms | 22.10 ms | 0.045 ms | typing 22.00 ms; dependency preparation 14.35 ms |
| NebulaLogger | 25.76 ms | 1.85 ms | 0.024 ms | lowering 10.03 ms |
| apex-recipes | 2.71 ms | 0.93 ms | 0.023 ms | typing 0.92 ms |
| fflib-apex-common | 2.03 ms | 0.10 ms | 0.033 ms | dependency preparation 0.61 ms |

The query calls are negligible in all four native cells; a query-side
optimization is therefore not justified by this workload. NPSP should be
profiled at the typing/dependency boundary, while NebulaLogger should be
profiled inside structural lowering. WASM internal phase timers remain zero by
design, so its wall-clock and binding measurements remain the decision
evidence.

The benchmark also records width-changing, character-typing and malformed
edit probes. A one-trial NebulaLogger native malformed-edit probe completed
without fallback errors and restored the original text; it is a coverage
probe, not a performance cohort.

## Accepted experiment: compact importable-method owner projection

`ImportableMethod` previously carried a complete cloned `DeclarationType` for
each Aura-enabled method. The language-server declaration generator consumes
only `owner.file`; the owner name is retained for the public projection test.
The native and WASM bindings now carry only `{ file, name }` for this field.

Against the previous five-trial NPSP cohort, cumulative host typing moved from
approximately **252.4 ms to 189.2 ms** native and **309.9 ms to 201.9 ms**
WASM. The integrated semantic edit-to-query median moved from **45.97 ms to
43.97 ms** native; the WASM total was **74.40 ms to 76.41 ms**, within the
observed noisy binding/runtime range. Retained Rust capacity was unchanged.
The host declaration snapshots and importable-method conformance tests remain
exact.

## Accepted experiment: width-changing body declaration reuse

For parser-provenanced edits wholly inside a body, declaration identities and
signature text are reused. The incremental path now rebases type/member/type
reference offsets and exposed-member UTF-16 line/column metadata, falling back
to full declaration lowering if any position overlaps the reparsed region.

An identical five-trial NebulaLogger large-file width probe measured:

| Backend | Insert before | Insert after | Delete before | Delete after |
|---|---:|---:|---:|---:|
| Native | 19.49 ms | 17.47 ms | 18.26 ms | 16.22 ms |
| WASM | 26.69 ms | 26.08 ms | 24.99 ms | 24.44 ms |

The native reduction is about 10% on both directions; the WASM reduction is
within noise but non-regressive. Fresh/incremental declaration-position and
semantic snapshots match, including UTF-16 position shifts. The benchmark
workload was extended to measure this edit shape directly; the existing
large-prefix edit is not a substitute for it.

## Accepted experiment: remove dependency-preparation staging allocations

`initialize_name_dependencies` now drains each file's already-deduplicated
`body_names` directly, builds the same sorted/deduplicated forward edges and
reverse postings, then restores the name map. It no longer creates a
workspace-wide staging vector, clones every body name list, or clones each
body key merely to recover its owning file.

The NPSP five-trial native median moved from **16.45 ms to 13.73 ms** for
dependency preparation, with semantic edit-to-query moving from **43.97 ms to
39.17 ms** in the same benchmark family. Logical retained Rust capacity moved
from **153.10 MiB to 150.58 MiB**. WASM retained capacity moved from
**126.84 MiB to 125.59 MiB**; its internal Rust phase timers remain zero, as
designed. Existing invalidation counts and all semantic-db fresh/incremental
tests remain unchanged.

This is a representation/allocation win without changing posting semantics.
Compact posting-list replacement and Rayon construction remain separate
experiments.

## Dependency preparation phase attribution

The update report now attributes dependency preparation to body-name map
take/restore, edge construction, per-body sort/deduplication, and reverse
posting insertion. A fresh five-trial NPSP native run reported medians of
**0 ms**, **0.266 ms**, **0.263 ms**, and **3.851 ms** for those phases,
respectively, against **14.579 ms** total preparation. The first phase is
below the microsecond timer resolution at this corpus size; WASM intentionally
reports zero for Rust timers. Reverse insertion is the largest named phase,
but it is only about one quarter of total preparation, so replacing the
posting representation is not yet justified without attributing the remaining
clear/setup work and proving an exact-refresh design. No postings or Rayon
change was retained from this measurement.

The follow-up split measured, in the same instrumented native cohort, medians
of **0.004 ms** clearing, **0.064 ms** path staging, **0.034 ms** forward-state
insertion, and **0.123 ms** final counting. The named phases totaled about
**5.90 ms** against **17.05 ms** preparation, leaving **11.14 ms** in
per-body iteration, hash-map lookup/key cloning and timing overhead. These
figures must not be added across independent medians; per-trial residuals were
**10.41–11.61 ms**. The extra per-body timers also raised total preparation
relative to the uninstrumented 14.58 ms cohort, so this attribution is a
diagnostic result, not a performance result. It identifies the next target as
per-body iteration and dependency-key map work rather than `clear`, path
staging, or final counting.

## Experimental backlog: E1–E9

These are isolated research tracks. Each candidate must use equivalent
five-trial native/WASM workloads where applicable, compare fresh and
incremental answers, and be reverted if it is neutral, incorrect, or
regressive.

| ID | Experiment | Concrete prototype | Current decision |
|---|---|---|---|
| E1 | Arena allocation | Measure transient allocation counts/bytes around lowering and dependency preparation; only then try a scoped scratch arena that never owns retained `BodyHir`. | Queued behind allocation evidence; workspace-lifetime arenas are out of scope because files must be removable. |
| E2 | Compact collections | First measure `body_names` and `body_dependencies` length/capacity distributions, then test a bounded inline representation for short per-body vectors. Reverse postings remain a separate exact-membership experiment. | Flat-slab prototypes rejected below; current `Vec` representation retained. |
| E3 | Parallel file indexing | Under the native `parallel` feature, lower initially indexed files with Rayon, collect in input order, and merge into `WorkspaceIndex` serially. WASM remains serial. | Accepted below; deterministic IDs/snapshots and cold-index improvement passed. |
| E4 | Parallel body lowering | Parallelize only ordinary method/constructor jobs with stable source-order merge; keep initializers, triggers, declarations and mutations serial. | Accepted below with a native threshold of 32 ordinary bodies; WASM remains serial. |
| E5 | Cache-friendly graph storage | Compare exact sorted postings against the current `HashSet` without changing invalidation membership or lifecycle semantics. | Queued; current residual attribution does not yet prove a graph redesign wins. |
| E6 | Temporary buffer reuse | Reuse expression/statement traversal stacks per lowering invocation while keeping returned HIR vectors owned. | Rejected: native gains were below threshold and WASM regressed. |
| E7 | SIMD scanning | Profile both lexers first; only test safe scanning changes if a scanner loop is a demonstrated end-to-end hotspot. | Blocked by absent hotspot evidence; no unsafe SIMD under the current safety policy. |
| E8 | Boundary projections | Measure JSON/string cloning and WASM getter-copy payloads; compare a compact/batched projection while preserving a byte-equivalent host adapter. | Queued; WASM JSON/getter paths are the highest-value boundary target. |
| E9 | Compiler optimization | Run isolated pinned release variants for LTO/codegen units on native and WASM; PGO requires a repository-pinned LLVM profile workflow. | Native matrix was neutral; WASM and PGO remain blocked/queued for the same reproducible workflow. |

### E6 evidence

The E6 scratch prototype reused only traversal stacks and passed all focused
semantic tests. Five-trial integrated medians were:

| Corpus/backend | Before | After | Result |
|---|---:|---:|---|
| NPSP native edit-to-query | 40.282 ms | 39.859 ms | Neutral |
| NebulaLogger native edit-to-query | 25.617 ms | 25.436 ms | Neutral |
| NPSP WASM edit-to-query | 77.301 ms | 79.916 ms | Rejected, regressive |

Retained capacity and semantic snapshots were unchanged. The prototype was
removed rather than retained for architectural reasons.

### E3 evidence: deterministic native file lowering

The native `parallel` feature now lowers deferred initial-index files with
Rayon, collects results in input order, and performs all interner, ID, index
and dependency-state mutation serially. The WASM build does not enable the
feature and remains the serial control.

Against the same instrumented serial baseline, five-trial medians were:

| Corpus/backend | Cold index before | Cold index after | Peak RSS before | Peak RSS after |
|---|---:|---:|---:|---:|
| NPSP native | 546 ms | 424 ms | 470.6 MiB | 477.2 MiB |
| NebulaLogger native | 162 ms | 142 ms | 203.8 MiB | 210.1 MiB |

The native improvements are approximately **22%** and **12%**. RSS increases
were approximately **1.4%** and **3.1%**, below the 5% gate. Semantic
edit-to-query remained within the baseline range: NPSP **40.28→40.38 ms** and
NebulaLogger **25.62→25.66 ms**. The WASM serial control remained
non-regressive within its high variance.

Repeated parallel builds have identical semantic snapshots and dependency
statistics after the serial merge. The dedicated determinism test passes with
the `parallel` feature, all 184 Rust unit tests pass with it, and the native
conformance suite passes. This is retained as a cold-index-only optimization;
incremental replacement paths are unchanged.

The worker-count follow-up used the process-wide Rayon limit and five fresh
trials per point. Four workers were the useful plateau; eight workers added
RSS without improving the large corpora:

| Corpus | 1 worker | 2 workers | 4 workers | 8 workers | Peak RSS at 4 workers |
|---|---:|---:|---:|---:|---:|
| NPSP cold index | 614 ms | 470 ms | 434 ms | 445 ms | 449.4 MiB |
| NebulaLogger cold index | 207 ms | 168 ms | 154 ms | 161 ms | 194.3 MiB |
| fflib-apex-common cold index | 16 ms | 13 ms | 11 ms | 10 ms | 99.5 MiB |
| apex-recipes cold index | 50 ms | 35 ms | 34 ms | 35 ms | 102.1 MiB |

NPSP edit-to-query at 1/2/4/8 workers was 44.35/39.83/40.07/45.57 ms;
NebulaLogger was 29.51/28.65/28.17/28.62 ms. Retained Rust capacity was
unchanged at the displayed precision. Four workers is retained as the
measurement recommendation; the existing default pool behavior is unchanged.

### E4 evidence: parallel independent body lowering

The first prototype built stable method/constructor jobs, lowered them with
Rayon, and inserted results serially in source order. It preserved focused
semantic tests and deterministic snapshots, but did not meet the integrated
acceptance gate:

| Corpus/backend | Cold index with E3 | Cold index with E4 | Semantic lowering with E3 | Semantic lowering with E4 |
|---|---:|---:|---:|---:|
| NPSP native | 424 ms | 429 ms | 1.433 ms | 0.875 ms |
| NebulaLogger native | 142 ms | 137 ms | 10.165 ms | 5.113 ms |

The lowering phase improved substantially, but total indexing improved only
about **3.5%** on NebulaLogger and regressed about **1%** on NPSP; edit-to-query
was unchanged. Peak RSS remained within the 5% bound, but the end-to-end
improvement gate was not met. That unthresholded prototype was reverted.

The retry retained the same stable merge but schedules only when a file has at
least 32 ordinary method/constructor bodies. Five-trial native medians, with
the four-worker E3 control, were:

| Corpus | Cold index control→threshold 32 | Edit-to-query control→threshold 32 | Lowering control→threshold 32 | Peak RSS at threshold 32 |
|---|---:|---:|---:|---:|
| NPSP | 434→430 ms | 40.07→39.29 ms | 1.438→0.872 ms | 450.3 MiB |
| NebulaLogger | 154→138 ms | 28.17→21.59 ms | 10.726→6.065 ms | 194.9 MiB |
| fflib-apex-common | 11→9 ms | 2.61→1.95 ms | 0.710→0.483 ms | 99.2 MiB |
| apex-recipes | 34→27 ms | 2.95→2.32 ms | 0.427→0.293 ms | 101.6 MiB |

The small-corpus lowering medians were unchanged at the displayed precision;
their cold-index and edit-path results improved or remained within noise. The
threshold sweep did not show a better common setting: NPSP/NebulaLogger
thresholds 16/32/64 produced cold-index medians of 430/430/440 and
142/138/141 ms respectively with four workers. The maximum RSS difference was
below 1% against the corresponding control. The default is therefore 32, with
`TATZEROKO_PARALLEL_BODY_THRESHOLD` retained as a measurement override.

The accepted implementation leaves initializers, accessors, triggers,
declarations and syntax-delta selection serial, and is compiled only for the
native `parallel` feature. Deterministic snapshots, semantic tests, native
conformance and the serial WASM path remain passing.

#### E3/E4 robustness audit

The accepted E3 implementation is retained, not merely measured: native
initial indexing uses Rayon and the serial merge preserves the deterministic
IDs and snapshots. However, the recommendation of four workers is not a
production pool-size setting. The current code uses Rayon’s process-global
pool, whose default is one worker per logical CPU; `RAYON_NUM_THREADS` was used
only for the experiment. The pool is not owned by a `WorkspaceIndex`, so it
does not have an explicit semantic-workspace shutdown hook. This leaves a
potential oversubscription case when the Node `FactsExtractor` pool and the
semantic pool are active together. The addon lifecycle stress suite completed
40 dispose, collect and teardown cycles for both process and worker modes
without a crash, but that does not prove the global pool’s lifetime is bounded.

The threshold robustness matrix used one synthetic file per case, five fresh
native trials, and 1/2/4/8 Rayon workers. “Simple” bodies return one
expression; “complex” bodies include a loop, conditional and several
statements:

| Fixture | Bodies | Complexity | Threshold 32 at 1/2/4/8 workers: cold index | Threshold 32 at 1/2/4/8 workers: edit |
|---|---:|---|---:|---:|
| small | 16 | simple | 2.0/2.0/2.0/2.0 ms | 0.13/0.14/0.13/0.13 ms |
| medium-simple | 64 | simple | 2.0/2.0/2.0/2.0 ms | 0.39/0.42/0.43/0.48 ms |
| medium-complex | 64 | complex | 2.0/2.0/3.0/3.0 ms | 0.72/0.71/0.69/0.76 ms |
| large-complex | 256 | complex | 4.0/4.0/4.0/4.0 ms | 2.31/2.16/1.97/2.01 ms |

The 256-body complex fixture benefits from parallel lowering, while 64
trivial/medium fixtures do not; RSS rose by at most about 1 MiB in these small
fixtures. Real-corpus threshold sweeps at four workers also had no universal
winner: NPSP cold-index medians at thresholds 32/64/128/256 were
440/434/435/429 ms, while NebulaLogger was 139/141/138/141 ms. The threshold
of 32 is therefore a measured corpus optimization, not a robust complexity
model. Fewer than 32 bodies and body complexity below the large-file regime
remain serial by design. The native/WASM feature split is correct and the
WASM threshold environment variable has no effect, but no targeted WASM
thread-initialization test exists because the build has no `parallel` feature.

This audit retains E3 and the current bounded E4 implementation for the
existing native workload, while recording two follow-ups before claiming
general CPU-count robustness: an owned pool policy that avoids
FactsExtractor/semantic oversubscription, and a body-work estimate that
distinguishes many trivial bodies from fewer complex ones.

#### Adaptive lowering prototype

A cheap adaptive prototype summed each body's existing syntax-tree token span
and enabled parallel lowering only when the fixed body-count threshold and a
2,048-token work threshold were both met. It avoided scheduling for the
16-body fixture, but it did not beat the fixed threshold consistently:

| Fixture | Fixed edit | Adaptive edit | Fixed lowering | Adaptive lowering |
|---|---:|---:|---:|---:|
| 16 simple bodies | 0.13 ms | 0.12 ms | 0.035 ms | 0.035 ms |
| 64 simple bodies | 0.41 ms | 0.44 ms | 0.170 ms | 0.178 ms |
| 64 complex bodies | 0.64 ms | 0.63 ms | 0.294 ms | 0.294 ms |
| 256 complex bodies | 1.96 ms | 2.01 ms | 0.894 ms | 0.898 ms |

On the real four-worker corpora, fixed→adaptive medians were NPSP
**438→437 ms** cold index and **40.46→42.00 ms** edit-to-query; NebulaLogger
was **147→151 ms** and **22.28→23.64 ms**. The token-span estimate is cheap,
but it did not meet the latency gate and was reverted. The fixed threshold of
32 remains the bounded production behavior.

### Concurrency architecture consolidation

The review confirmed three separate concurrency regimes:

1. E3/E4 use Rayon’s process-global pool.
2. `FactsExtractor` owns a private Rayon pool and explicitly joins its spawned
   threads on `dispose`/`Drop`.
3. Multiple workspaces or extractors can therefore create competing pools.

No worker count was hard-coded from the current machine, and the established
FactsExtractor lifecycle was preserved. Existing stress passed 40 process and
worker-mode dispose/collect/teardown cycles, but it does not prove semantic
pool shutdown: a semantic workspace has no explicit dispose owner, and the
global Rayon pool has no environment-level join hook. Nested E3/E4 work stays
inside Rayon’s existing pool rather than creating a second semantic pool, but
FactsExtractor plus semantic indexing can still oversubscribe.

The safe consolidation design is a shared native compute runtime owned at the
Node environment boundary, with one bounded pool, active-operation tracking,
two-phase shutdown and explicit sharing between FactsExtractor and semantic
workspaces. Core should receive an execution context rather than own a
process-global singleton. This was not landed in this batch because it changes
native construction and disposal APIs; the required concurrent extractor plus
semantic-indexing stress and shutdown-race tests do not yet exist. WASM
remains serial and outside this runtime.

### NPSP typing and dependency preparation

The latest five-trial four-worker NPSP native cohort measured:

| Phase | Median |
|---|---:|
| Cold index | 433 ms |
| Semantic edit-to-query | 42.02 ms |
| Typing/publication phase | 16.42 ms |
| Dependency preparation | 15.83 ms |
| Body lowering | 0.958 ms |
| Invalidation | 0.038 ms |

This confirms that typing/publication and per-body dependency preparation are
larger remaining targets than lowering or invalidation. No typing cache or
dependency representation change was landed: publication boundaries and
byte-identical declarations need dedicated instrumentation first. The next
bounded probe should separate Rust typing, project declaration generation,
serialization and host publication, then measure a project-fingerprint cache.

### E9 evidence: native LTO/codegen-unit matrix

Using the pinned Rust 1.100.1 toolchain and isolated Cargo target
directories, the native addon was built with the current `lto=true,
codegen-units=1` profile, `lto=thin, codegen-units=4`, and
`lto=false, codegen-units=16`. The variants were swapped into the same
five-trial fresh-process harness and restored afterward.

| Variant | NPSP cold index | NebulaLogger cold index | NPSP edit-to-query | NebulaLogger edit-to-query | Addon |
|---|---:|---:|---:|---:|---:|
| Current `fat/1` | 443 ms | 141 ms | 40.40 ms | 25.64 ms | 1.9 MiB |
| `thin/4` | 425 ms | 143 ms | 40.92 ms | 25.64 ms | 2.3 MiB |
| `false/16` | 430 ms | 144 ms | 40.96 ms | 26.35 ms | 2.4 MiB |

The thin variant's NPSP improvement did not reproduce on NebulaLogger and
both alternatives increased artifact size and did not improve edit-to-query.
The native compiler experiment is therefore **neutral/rejected**. No compiler
flags changed in production. A matching WASM variant matrix and PGO remain
blocked until the repository has a pinned, reproducible profile workflow;
native results cannot be generalized to WASM.

### E2 evidence: retained per-body vector sizes

The native and WASM `dependencyStats()` projections now report vector counts,
item totals, retained capacities, and extrema. A direct initial-index
measurement was followed by one semantic edit to force dependency preparation.
The source corpus and backend produced identical vector counts and lengths.

| Corpus | Backend | Body-name vectors | Name items / capacity | Name min–max | Dependency vectors | Dependency items / capacity | Dependency min–max |
|---|---|---:|---:|---:|---:|---:|---:|
| NPSP | native/WASM | 14,760 | 225,511 / 318,844 | 0–219 | 14,761 | 450,767 / 452,328 | 0–438 |
| NebulaLogger | native/WASM | 3,146 | 63,777 / 95,500 | 0–194 | 3,147 | 127,554 / 127,554 | 0–388 |

Average body-name vectors contain **15.3/20.3** entries and retain
**21.6/30.4** slots on NPSP/NebulaLogger. Prepared dependency vectors average
**30.5/40.5** entries and retain **30.6/40.5** slots. The broad maxima and the
lack of percentile buckets did not justify choosing an inline bound. The
preferred flat per-file `body_names` slab was nevertheless tested as a bounded
prototype, followed by a `shrink_to_fit` variant. Both preserved deterministic
snapshots, reverse memberships, native/WASM conformance and query results, but
failed the retained-capacity gate:

| Variant | NPSP cold index | NebulaLogger cold index | NPSP retained | NebulaLogger retained |
|---|---:|---:|---:|---:|
| Existing `HashMap<BodyId, Vec<NameId>>` | 450 ms | 153 ms | 150.6 MiB | 38.9 MiB |
| Flat slab | 421 ms | 144 ms | 152.8 MiB | 39.3 MiB |
| Flat slab + shrink | 433 ms | 147 ms | 152.1 MiB | 39.0 MiB |

These are five-trial native medians on the same fresh-process harness; the
small-corpus results were neutral within measurement noise. The slab reduced
the number of per-body value allocations conceptually, but file-level slab and
span capacities outweighed that saving in the retained estimate. Exact
allocator counts were not available in the integrated Node harness, so vector
counts and retained capacities are the allocation proxy. The slab prototypes
were reverted and the original `Vec` storage remains.

## E1/E5/E6/E7 follow-up batch

### E1: bounded arena allocation

E1 was kept diagnostic rather than introducing a workspace-lifetime arena.
The existing phase instrumentation separates lowering, dependency preparation,
body-name staging, edge construction, sorting/deduplication, reverse insertion
and retained capacity. On the five-trial native control, dependency
preparation was **15.09 ms** on NPSP and **3.85 ms** on NebulaLogger; the
retained semantic capacities were **143.6 MiB** and **37.0 MiB**. These numbers
identify dependency preparation as a target, but do not attribute enough work
to transient HIR allocation to justify an arena. Long-lived HIR remains owned
by `FileState`; an arena would risk retaining removed-file state.

No arena prototype was retained. The next E1 gate, if allocation counters are
added to a benchmark-only probe, is to show transient allocation bytes and
reallocations independently of retained HIR before attempting worker-local
scratch reuse. This avoids confusing an allocation-count win with a semantic
database memory win.

### E5: cache-friendly reverse postings

A bounded prototype replaced each reverse `HashSet<BodyId>` with a sorted
`Vec<BodyId>`, leaving dependency keys, lifecycle states and invalidation
membership unchanged. It passed the focused semantic suite and clippy, but
failed the latency gate because ordered insertion/removal costs exceeded the
iteration locality benefit:

| Corpus | Cold index baseline→sorted | Edit-to-query baseline→sorted | Dependency preparation baseline→sorted | Retained capacity baseline→sorted |
|---|---:|---:|---:|---:|
| NPSP | 420→453 ms | 40.16→62.05 ms | 15.09→37.11 ms | 143.6→143.3 MiB |
| NebulaLogger | 139→139 ms | 21.11→25.73 ms | 3.85→6.40 ms | 37.0→37.0 MiB |
| fflib-apex-common | 9→9 ms | 2.33→2.45 ms | 0.69→0.79 ms | 7.0→6.9 MiB |
| apex-recipes | 28→27 ms | 2.50→2.72 ms | 0.89→1.06 ms | 7.2→7.2 MiB |

All values are five-trial native medians from fresh processes. The sorted
prototype was reverted. This rejects a broad contiguous reverse-posting
replacement; no dense bitset or outer-map redesign is justified by the
measured result.

### E6: allocation reuse

E6 remains rejected. The prior worker-local traversal-stack reuse prototype
was neutral on native edit-to-query, regressed WASM, and did not change
retained capacity. E1 found no new allocation attribution that would justify
reopening it. Reusing retained HIR vectors or sharing scratch across Rayon
jobs remains out of scope because it would complicate file removal and
parallel ownership.

### E7: safe SIMD

E7 remains blocked. The lexer and UTF-16 paths have candidate scan loops, but
no current CPU profile establishes that they dominate the measured native or
WASM semantic workloads. The project denies unsafe code, so no target-specific
intrinsics were added. A future E7 attempt requires a profile-backed safe
formulation with portable fallback and conformance cases for Unicode,
unterminated strings/comments, delimiters at EOF and malformed input.

## Completed experiment: compact resolved type dependency keys

**Hypothesis:** exact dependency edges retained a full `TypeKey` (path plus
qualified-name vectors) in every body dependency. The workspace already has a
stable `TypeId` for each indexed declaration, so internal graph edges can use
that compact identity without changing public resolution results.

**Implementation:** changed internal `DependencyKey::Type(TypeKey)` edges to
`DependencyKey::Type(TypeId)`. Type-key lookup remains authoritative for
public APIs and declaration comparison; changed declarations resolve their
stable IDs before invalidation. The same batch prevents unchanged bodies from
preserving dependencies when their owning type declaration changes, and limits
project-snapshot metadata invalidation to bodies in that project.

**After five sequential fresh-process trials:**

| Corpus | Backend | Semantic edit before | Semantic edit after | Decision |
|---|---|---:|---:|---|
| NPSP | native | 38.11 ms | 35.76 ms | Keep |
| NPSP | WASM | 89.75 ms | 86.57 ms | Keep |
| NebulaLogger | native | 35.89 ms | 36.17 ms | Neutral; keep for NPSP |
| NebulaLogger | WASM | 57.98 ms | 56.75 ms | Neutral; keep for NPSP |

The NPSP native improvement is approximately **6.2%** and the WASM improvement
**3.5%**. Retained-capacity medians were effectively unchanged, so this is a
latency/layout win rather than a material memory reduction. Fresh/incremental
inheritance coverage and project-scoped metadata invalidation regressions were
added; all Rust, native/WASM and differential checks passed.

## Rejected experiment: remove the temporary body-name clone

**Hypothesis:** avoiding the temporary clone of each body’s `Vec<NameId>` in
lazy preparation would materially reduce the first semantic edit.

**Result:** rejected as neutral. Five trials moved NPSP native dependency
preparation from **32.94 → 32.45 ms** and semantic edit latency from
**35.76 → 35.26 ms**, with overlapping raw distributions and no retained
memory change. The implementation was reverted rather than adding a second
allocation-heavy staging map.

## Completed experiment: faster reverse dependency graph hashing

**Hypothesis:** the reverse dependency graph is dominated by short-lived
`NameId`, `TypeId`, `MemberKey` and `BodyId` hash operations. The repository
already pins `rustc-hash` for other hot indexes, so using its deterministic
non-cryptographic hasher only for the internal dependency map and dependent
sets could reduce graph preparation without changing collection semantics.

**Implementation:** changed `WorkspaceIndex.dependencies` to
`HashMap<DependencyKey, HashSet<BodyId, FxBuildHasher>, FxBuildHasher>`.
All graph ordering, deduplication, invalidation breadth and public contracts
remain unchanged.

**After five sequential fresh-process trials:**

| Corpus | Backend | Semantic edit before | Semantic edit after | Peak RSS after | Retained capacity after | Decision |
|---|---|---:|---:|---:|---:|---|
| NPSP | native | 35.76 ms | 25.78 ms | 467.5 MiB | 170.2 MiB | Keep |
| NPSP | WASM | 86.57 ms | 53.60 ms | 441.9 MiB | 132.9 MiB | Keep |
| NebulaLogger | native | 36.17 ms | 32.36 ms | 194.6 MiB | 44.5 MiB | Keep |
| NebulaLogger | WASM | 56.75 ms | 45.78 ms | 202.2 MiB | 35.6 MiB | Keep |

This is approximately **28% faster native / 38% faster WASM** for NPSP and
**11% faster native / 19% faster WASM** for NebulaLogger. The largest gain is
in first-edit dependency preparation; no semantic computation was removed and
the existing reverse-edge representation remains easy to inspect.

## Completed experiment: intern member dependency keys

**Hypothesis:** `DependencyKey::Member(MemberKey)` duplicated a full owner
type key and member name in every forward edge and reverse-map key. A stable
workspace-local `MemberId` can preserve the declaration identity while making
dependency edges compact.

**Implementation:** added an internal `MemberKey → MemberId` interner and
changed member dependency edges to `MemberId`. Capacity accounting includes the
interner so the memory trade-off is measured rather than hidden.

**After five sequential fresh-process trials:**

| Corpus | Backend | Semantic edit before | Semantic edit after | Retained capacity before | Retained capacity after | Decision |
|---|---|---:|---:|---:|---:|---|
| NPSP | native | 25.78 ms | 17.25 ms | 170.2 MiB | 145.8 MiB | Keep |
| NPSP | WASM | 53.60 ms | 30.28 ms | 132.9 MiB | 120.7 MiB | Keep |
| NebulaLogger | native | 32.36 ms | 30.11 ms | 44.5 MiB | 37.5 MiB | Keep |
| NebulaLogger | WASM | 45.78 ms | 41.75 ms | 35.6 MiB | 32.0 MiB | Keep |

This reduces NPSP semantic-edit latency by approximately **33% native / 43%
WASM**, and retained capacity by approximately **14% native / 9% WASM**.
NebulaLogger retained capacity falls approximately **16% native / 10% WASM**
with no latency regression. The smaller fflib-apex-common and apex-recipes
corpora also completed successfully without regressions; their native edits
were 1.93 ms and 1.64 ms respectively.

## Rejected experiment: split `updateFile` from `updateFileWithFacts`

**Hypothesis:** the WASM boundary might spend meaningful time serializing
facts that the language-server path does not always consume, so a separate
no-facts update method could reduce edit latency.

**Result:** rejected as neutral on the measured workload. Three isolated NPSP
trials on the 131,968-byte largest file measured native `updateFile` at
**15.81 ms** versus **16.42 ms** for `updateFileWithFacts`; WASM measured
**21.56 ms** versus **21.77 ms**. The difference is too small and the host
still needs facts on recovery/indexing paths to justify another boundary API.

The remaining large-file gap is lowering: NebulaLogger's integrated native
semantic edit includes approximately **21 ms** of lowering for its largest
681 KB file. The synthetic core semantic benchmark is approximately **3.88
µs**, so it is not representative evidence for the production-sized edit.

## Completed experiment: reuse the indexed declaration owner

**Hypothesis:** `lower_bodies_from` already iterates `Facts.types` in source
order, but scanned every lowered type again for each member to find its owner.
The parallel `type_index` already identifies the declaration directly.

**Implementation:** reused the indexed `LoweredDeclarations` entry and searched
only its members. This removes a repeated workspace-local type scan without
changing body keys, recovery behavior, positions or HIR construction.

**After five fresh-process trials:**

| Corpus | Backend | Semantic edit before | Semantic edit after | Lowering before | Lowering after | Decision |
|---|---|---:|---:|---:|---:|---|
| NPSP | native | 17.25 ms | 17.09 ms | 1.65 ms | 1.58 ms | Keep |
| NPSP | WASM | 30.28 ms | 29.92 ms | host-timed | host-timed | Keep |
| NebulaLogger | native | 30.11 ms | 28.61 ms | 21.14 ms | 19.84 ms | Keep |
| NebulaLogger | WASM | 41.75 ms | 42.75 ms | host-timed | host-timed | Within variance |

The main observed gain is approximately **6%** on NebulaLogger native lowering;
retained capacity was unchanged. Fresh/incremental differentials and native
conformance passed.

## Rejected experiment: temporary declaration offset indexes

**Hypothesis:** repeated reverse scans from declaration positions to keys
could be replaced by temporary offset-to-key hash maps during additional-body
lowering.

**Result:** rejected. The map construction and hashing overhead outweighed
the scans across all four corpora. NebulaLogger native semantic edit rose
from **28.61 to 33.21 ms** and NPSP native from **17.09 to 19.69 ms**;
WASM and the smaller corpora showed the same direction. The original
position-map representation was restored.

## Four-corpus checkpoint after owner lookup

Five fresh-process trials on the current branch report the following medians.
`Sustained` is the harness's repeated-edit median; retained capacity and RSS
are logical Rust capacity and peak process RSS respectively.

| Corpus | Backend | Startup/index | Warm query | Semantic edit | Sustained edit | Lowering | Dependency prep | Retained capacity | Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| NPSP | native | 577 ms | 9.63 ms | 17.09 ms | 0.046 ms | 1.58 ms | 14.62 ms | 152.9 MiB | 438.2 MiB |
| NPSP | WASM | 755 ms | 14.81 ms | 29.92 ms | 0.078 ms | — | — | 120.8 MiB | 428.2 MiB |
| NebulaLogger | native | 179 ms | 2.81 ms | 28.61 ms | 0.010 ms | 19.84 ms | 3.60 ms | 37.5 MiB | 184.4 MiB |
| NebulaLogger | WASM | 230 ms | 5.12 ms | 42.75 ms | 0.016 ms | — | — | 32.0 MiB | 195.3 MiB |
| fflib-apex-common | native | 16 ms | 8.87 ms | 2.03 ms | 0.202 ms | 0.78 ms | 0.73 ms | 7.0 MiB | 97.0 MiB |
| fflib-apex-common | WASM | 34 ms | 15.37 ms | 3.71 ms | 0.390 ms | — | — | 5.6 MiB | 119.7 MiB |
| apex-recipes | native | 39 ms | 2.49 ms | 1.66 ms | 0.023 ms | 0.42 ms | 0.89 ms | 7.3 MiB | 100.3 MiB |
| apex-recipes | WASM | 58 ms | 4.41 ms | 3.26 ms | 0.037 ms | — | — | 5.9 MiB | 119.4 MiB |

WASM phase timings are not exposed by the current host report, but its
end-to-end distributions, retained capacity and RSS remain included. The next
instrumentation target is a phase report shared by both bindings so lowering
and dependency-preparation comparisons do not depend on host-side gaps.

## Instrumentation milestone: unchanged-work characterization

The shared core update report now exposes `unchangedBodies`,
`unchangedDeclarations`, `totalBodies`, and `totalDeclarations` through both
native and WASM bindings. These are characterization counters: they identify
position-independent artifacts that the current implementation still fully
re-lowers, rather than claiming that reuse has already occurred.

This keeps the reuse gate explicit:

- body HIR equality excludes positions, so position-only edits can report
  unchanged bodies while replacing current position tables;
- declaration equality is checked by the existing semantic item comparison;
- malformed or structurally changed artifacts are not counted as reusable;
- dependency preservation remains governed by `preserved_dependencies`, not by
  these counters.

The next implementation milestone can therefore compare avoided lowering work
against this baseline without changing semantic invalidation policy.

## Rejected experiments: structural HIR sharing and broad body reuse

Structural sharing behind `Arc` reused **67/68** NPSP bodies and **570/571**
NebulaLogger bodies after a one-body edit, but did not avoid the initial full
lowering and regressed the integrated distributions. A pre-lowering verifier
that reconstructed only position tables for every unchanged body also
regressed NebulaLogger native/WASM semantic edits to **38.12/76.45 ms**.
A 256-token threshold remained worse at **36.05/74.98 ms**. Both approaches
were reverted. Future reuse must use syntax-delta provenance to avoid scanning
all candidates.

## Rejected experiment: omit conservative-edge sorting

**Hypothesis:** `register_body_names` already deduplicates names, so the
conservative `Name`/`Metadata` edge pairs might not need sorting and
deduplication during initial dependency preparation.

**Result:** rejected. The five-trial distributions regressed across the
measured corpora: NPSP native semantic edit rose from **17.09 to 20.34 ms**
and preparation from **14.7 to 17.6 ms**; NebulaLogger native rose from
**28.61 to 33.16 ms**. WASM also regressed materially. The existing sort and
deduplication path was restored; graph correctness and retained capacity were
unchanged.

## Lifecycle measurement: stable identity retention

Twenty repeated declaration edits to NPSP's largest file increased estimated
owned capacity by only **1,980 bytes native** and **1,880 bytes WASM**. This is
the expected cost of retaining stable IDs and newly introduced declaration
names; no unbounded dependency-edge growth was observed in this short series.
Longer churn series remain useful, but ID compaction is not currently a
priority over large-file lowering.

## Rejected experiment: sort-and-dedup body names

**Hypothesis:** replacing per-token `Vec::contains` with sort-and-dedup would
reduce quadratic name collection during indexing.

**Result:** rejected. Unconditional sort-and-dedup improved NPSP indexing from
602 to 557 ms but regressed NebulaLogger indexing from 182 to 190 ms and its
native semantic edit from 30.11 to 31.44 ms. A thresholded hybrid restored
the small-body path but produced no durable improvement: NPSP native semantic
edit was 17.25 ms before and 17.89 ms after, while NebulaLogger remained
within noise. The existing representation was restored.

## Acceptance rule

An experiment is kept only when it improves the target metric beyond
run-to-run variance, preserves all semantic and lifecycle gates, and records
the memory trade-off. Neutral or regressive experiments are reverted and
recorded here with their measurements.

The first implementation target is instrumentation, not Rayon, SIMD, arenas or
new caches. The measured semantic-edit regressions must be decomposed before
storage or parallelism changes are proposed.
