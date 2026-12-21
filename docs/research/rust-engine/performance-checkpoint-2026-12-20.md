# Consolidated Rust performance checkpoint: 2026-12-20

This checkpoint contains **60 fresh-process trials**: five trials for each of four corpora and three backends on `darwin-arm64`, Node `v24.22.1`. Values are `median/p95`; p95 is interpolated from the five raw trials and is a variability indicator, not a production percentile. The original cohort remains preserved in `artifacts/performance/`. The post-fix cohort and summary are recorded in `artifacts/performance/rust-performance-initial-layout-fix-2026-12-20.json`.

## Main measurements

| Corpus | Backend | Init | Index | Body edit | Body edit→query | Structural edit | Structural edit→query | Sustained edit | Warm batch | Peak RSS MiB | Retained MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| NPSP | native | 544.970/553.644 | 545.000/553.600 | 4.898/5.084 | 32.800/33.461 | 17.000/17.480 | 43.464/43.939 | 0.066/0.068 | 10.067/11.757 | 454.9 | 146.0 |
| NPSP | typescript | 500.966/511.288 | 501.000/511.000 | 2.953/3.168 | 22.078/22.647 | 1.307/1.365 | 18.769/19.381 | 0.061/0.062 | 11.992/12.719 | 333.0 | — |
| NPSP | wasm | 785.797/788.673 | 786.000/788.800 | 7.417/7.526 | 39.702/39.995 | 32.281/40.544 | 68.713/77.486 | 0.125/0.126 | 15.595/15.672 | 436.3 | 121.0 |
| NebulaLogger | native | 170.674/177.531 | 171.000/177.200 | 1.017/1.083 | 4.038/4.461 | 23.594/26.144 | 26.508/29.542 | 0.046/0.047 | 2.995/3.083 | 191.7 | 37.5 |
| NebulaLogger | typescript | 146.130/150.584 | 146.000/150.200 | 0.847/0.902 | 4.303/4.571 | 6.281/6.538 | 10.977/11.262 | 0.020/0.021 | 3.971/4.015 | 184.3 | — |
| NebulaLogger | wasm | 230.680/235.154 | 231.000/234.800 | 2.743/2.894 | 6.607/6.926 | 39.295/39.780 | 43.075/43.473 | 0.088/0.091 | 5.542/5.628 | 195.8 | 32.0 |
| fflib-apex-common | native | 14.218/14.457 | 14.000/14.000 | 1.792/1.866 | 2.114/2.192 | 1.841/1.891 | 2.091/2.170 | 0.244/0.262 | 8.675/8.844 | 97.8 | 7.0 |
| fflib-apex-common | typescript | 14.111/14.432 | 14.000/14.000 | 0.970/1.204 | 1.323/1.582 | 0.556/0.735 | 0.925/1.174 | 0.231/0.264 | 12.256/12.694 | 112.6 | — |
| fflib-apex-common | wasm | 31.266/32.232 | 31.000/32.000 | 4.457/4.586 | 4.871/5.076 | 3.384/3.423 | 3.730/3.740 | 0.481/0.500 | 15.197/15.348 | 115.1 | 5.6 |
| apex-recipes | native | 33.225/34.338 | 33.000/34.000 | 0.643/0.675 | 2.095/2.230 | 1.555/1.577 | 2.585/2.588 | 0.098/0.099 | 2.351/2.435 | 101.2 | 7.4 |
| apex-recipes | typescript | 31.820/32.818 | 32.000/32.800 | 0.504/0.512 | 1.453/1.518 | 0.285/0.301 | 1.066/1.104 | 0.070/0.070 | 3.848/3.950 | 119.8 | — |
| apex-recipes | wasm | 53.277/54.694 | 53.000/54.600 | 2.192/2.255 | 3.791/3.839 | 3.050/3.107 | 4.611/4.688 | 0.119/0.120 | 4.200/4.235 | 116.1 | 5.9 |

Times are milliseconds. Warm batch is the harness’s three-round combined definition/hover/completion workload. The sustained column is the median of 40 same-width body edits per process; width-changing insert/delete and character-typing workloads are retained in each raw report.

## Native phase attribution and reuse

The initial-layout change keeps an empty deferred workspace out of
`LayoutDirty`. The integrated first body-only edit therefore skips global
preparation while still refreshing the changed body's exact dependencies.

| Corpus | First-body preparation | Bodies / edges | Lowering | Invalidation | Exact refresh | Refreshed bodies |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| NPSP | 0 ms | 0 / 0 | 0.049 ms | 0.003 ms | 0.032 ms | 7 |
| NebulaLogger | 0 ms | 0 / 0 | 0.020 ms | 0.002 ms | 0.028 ms | 2 |
| fflib-apex-common | 0 ms | 0 / 0 | 0.241 ms | 0.012 ms | 0.567 ms | 29 |
| apex-recipes | 0 ms | 0 / 0 | 0.031 ms | 0.001 ms | 0.069 ms | 3 |

Structural reuse is reflected by the delta counters in the reports; the
selected workload’s body-only sequence accepts its same-width deltas without
fallback. WASM internal phase clocks remain zero by design, so its wall-clock
columns are the valid comparison.

## Integrated first-body latency comparison

This comparison uses the first post-fix five-process cohort, before diagnostic
phase snapshots were added. Each cell is `median/p95` in milliseconds. The
left value is the previous canonical checkpoint; the right value is the
current post-fix result. TypeScript is the current integrated control.

| Corpus | Backend | Body edit | Body edit → query |
| --- | --- | ---: | ---: |
| NPSP | TypeScript | 0.577/0.593 → 0.603/0.610 | 15.772/16.285 → 16.380/16.835 |
| NPSP | Native | 15.379/16.664 → 0.683/0.770 | 38.652/41.498 → 24.200/26.686 |
| NPSP | WASM | 26.452/26.491 → 2.359/2.435 | 57.762/58.971 → 28.270/28.959 |
| NebulaLogger | TypeScript | 0.443/0.475 → 0.429/0.608 | 3.667/4.316 → 3.602/3.978 |
| NebulaLogger | Native | 4.096/4.163 → 0.412/0.418 | 6.351/6.431 → 2.751/2.814 |
| NebulaLogger | WASM | 7.956/8.038 → 1.862/1.915 | 10.609/10.623 → 4.460/4.564 |
| fflib-apex-common | TypeScript | 0.992/1.017 → 0.978/1.114 | 1.347/1.372 → 1.991/2.139 |
| fflib-apex-common | Native | 1.715/1.730 → 1.752/1.881 | 1.935/2.002 → 1.991/2.139 |
| fflib-apex-common | WASM | 4.137/4.646 → 4.189/4.280 | 4.396/4.952 → 4.453/4.563 |
| apex-recipes | TypeScript | 0.470/0.499 → 0.465/0.485 | 1.477/1.512 → 1.402/1.465 |
| apex-recipes | Native | 1.259/1.399 → 0.534/0.542 | 2.414/2.790 → 1.735/1.749 |
| apex-recipes | WASM | 3.414/3.440 → 2.058/2.127 | 4.877/4.890 → 3.432/3.532 |

Native and WASM independently show removal of the initial preparation spike.
The fflib native body-edit change is within run-to-run variance and is not
claimed as a universal speedup.

## Mixed sequence costs

| Corpus | Backend | Cross-project | Metadata sequence | Lifecycle sequence |
| --- | --- | ---: | ---: | ---: |
| NPSP | typescript | 12.404/13.582 | 0.286/0.346 | 38.912/41.063 |
| NPSP | native | 20.655/23.545 | 0.414/0.510 | 62.474/70.084 |
| NPSP | wasm | 22.466/23.227 | 1.269/1.343 | 71.328/86.609 |
| NebulaLogger | typescript | 2.568/2.923 | 0.305/0.327 | 7.746/8.074 |
| NebulaLogger | native | 1.392/1.412 | 0.691/0.698 | 4.931/5.017 |
| NebulaLogger | wasm | 1.738/1.861 | 2.597/2.737 | 6.190/6.609 |
| fflib-apex-common | typescript | 0.306/0.351 | 0.250/0.255 | 1.188/1.281 |
| fflib-apex-common | native | 0.410/0.420 | 0.293/0.301 | 1.564/1.607 |
| fflib-apex-common | wasm | 0.671/0.738 | 1.007/1.050 | 3.940/4.004 |
| apex-recipes | typescript | 0.488/0.529 | 0.245/0.258 | 2.147/2.188 |
| apex-recipes | native | 1.094/1.114 | 0.361/0.367 | 2.870/3.246 |
| apex-recipes | wasm | 1.133/1.162 | 1.089/1.128 | 3.889/3.925 |

## Correctness and state transitions

- Five focused tests cover body edits followed by provider declaration changes, metadata updates, layout visibility add/remove, cross-project changes, and `index_files` replacement after partial coverage.
- The first declaration edit after partial coverage may conservatively over-invalidate because the graph is rebuilt with name edges; the affected body is refreshed with exact edges. A subsequent unrelated declaration edit no longer invalidates it.
- Fresh/incremental semantic tests, native/WASM conformance and language-server tests passed. No production routing changes were made.
- The TypeScript rows use the same corpus scan, edit sequence and query workload; Rust rows use the real document store and selected native/WASM backend.

## Comparison and remaining bottlenecks

Compared with the preceding structural checkpoint, the accepted `b405343`
structural reuse, `1a11a5d` partial coverage and initial-layout fix preserve
sub-millisecond sustained editing while removing the integrated first-body
preparation spike. The populated-layout safety path remains conservative.
NPSP native remains preparation-bound, while NebulaLogger remains comparatively
lowering/binding-bound.

The next evidence gate is allocation/phase attribution inside
`initialize_name_dependencies` (body-name cloning, edge construction,
sort/deduplication and reverse insertion). Compact postings, Rayon, SIMD and
PGO remain research candidates rather than accepted changes: no current profile
justifies a speculative storage rewrite, parallel graph build, SIMD path or PGO
configuration.

## Raw artifacts

The 12 post-fix raw reports are listed in
`artifacts/performance/rust-performance-initial-layout-fix-2026-12-20.json`.
The earlier 12-report cohort remains in the same directory for comparison.
