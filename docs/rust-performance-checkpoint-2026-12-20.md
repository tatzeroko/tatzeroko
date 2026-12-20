# Consolidated Rust performance checkpoint: 2026-12-20

This checkpoint contains **60 fresh-process trials**: five trials for each of four corpora and three backends on `darwin-arm64`, Node `v24.22.1`. Values are `median/p95`; p95 is interpolated from the five raw trials and is a variability indicator, not a production percentile. The raw cohort is preserved in `artifacts/performance/` and summarized in `artifacts/performance/rust-performance-checkpoint-2026-12-20.json`.

## Main measurements

| Corpus | Backend | Init | Index | Body edit | Body edit→query | Structural edit | Structural edit→query | Sustained edit | Warm batch | Peak RSS MiB | Retained MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| NPSP | typescript | 446.965/449.982 | 447.000/449.800 | 0.577/0.593 | 15.772/16.285 | 1.193/1.223 | 17.340/17.779 | 0.060/0.061 | 11.119/11.390 | 338.1 | — |
| NPSP | native | 543.550/593.468 | 543.000/593.000 | 15.379/16.664 | 38.652/41.498 | 2.808/2.974 | 27.661/30.215 | 0.065/0.069 | 9.236/10.514 | 454.3 | 146.0 |
| NPSP | wasm | 739.712/747.909 | 740.000/747.800 | 26.452/26.491 | 57.762/58.971 | 4.527/4.618 | 33.770/35.063 | 0.119/0.121 | 14.434/16.677 | 446.5 | 121.0 |
| NebulaLogger | typescript | 155.040/163.762 | 155.000/163.600 | 0.443/0.475 | 3.667/4.316 | 6.891/6.984 | 11.539/12.334 | 0.021/0.025 | 4.000/4.133 | 185.3 | — |
| NebulaLogger | native | 161.901/166.323 | 162.000/166.600 | 4.096/4.163 | 6.351/6.431 | 18.538/18.574 | 21.167/21.292 | 0.043/0.044 | 2.784/2.826 | 193.5 | 37.5 |
| NebulaLogger | wasm | 209.884/211.670 | 210.000/211.800 | 7.956/8.038 | 10.609/10.623 | 29.546/31.418 | 33.204/34.918 | 0.083/0.085 | 5.203/5.350 | 198.3 | 32.0 |
| fflib-apex-common | typescript | 14.628/14.931 | 15.000/15.000 | 0.992/1.017 | 1.347/1.372 | 0.585/0.646 | 1.068/1.112 | 0.235/0.237 | 12.360/12.650 | 111.6 | — |
| fflib-apex-common | native | 13.141/13.270 | 13.000/13.000 | 1.715/1.730 | 1.935/2.002 | 1.179/1.254 | 1.374/1.471 | 0.223/0.225 | 8.143/8.497 | 97.7 | 7.0 |
| fflib-apex-common | wasm | 29.817/29.922 | 30.000/30.000 | 4.137/4.646 | 4.396/4.952 | 2.199/2.238 | 2.468/2.548 | 0.474/0.475 | 14.512/14.724 | 114.1 | 5.6 |
| apex-recipes | typescript | 35.641/36.415 | 36.000/36.000 | 0.470/0.499 | 1.477/1.512 | 0.313/0.323 | 1.126/1.172 | 0.070/0.071 | 4.000/4.278 | 119.5 | — |
| apex-recipes | native | 31.507/34.797 | 31.000/34.400 | 1.259/1.399 | 2.414/2.790 | 0.674/0.768 | 1.643/1.828 | 0.097/0.099 | 2.215/2.313 | 101.6 | 7.4 |
| apex-recipes | wasm | 51.625/52.457 | 52.000/52.800 | 3.414/3.440 | 4.877/4.890 | 1.327/1.388 | 2.601/2.796 | 0.118/0.119 | 4.057/4.093 | 116.1 | 5.9 |

Times are milliseconds. Warm batch is the harness’s three-round combined definition/hover/completion workload. The sustained column is the median of 40 same-width body edits per process; width-changing insert/delete and character-typing workloads are retained in each raw report.

## Native phase attribution and reuse

The first body-only edit is the point at which the integrated service builds
its deferred graph. Because the service sets its initial workspace layout before
indexing, this realistic host sequence is `LayoutDirty` and conservatively pays
preparation; the direct `WorkspaceIndex` partial-state tests prove the
`1a11a5d` skip path separately. The table distinguishes that first-body cost
from the later structural edit.

| Corpus | First-body preparation | Bodies / edges | Structural lowering | Structural invalidation | Structural refresh | Reused bodies | Lowered bodies |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| NPSP | 14.672 ms | 14760 / 451022 | 1.425 ms | 0.029 ms | 0.000 ms | 240 | 40 |
| NebulaLogger | 3.690 ms | 3146 / 127554 | 9.724 ms | 0.208 ms | 0.000 ms | 40 | 40 |
| fflib-apex-common | 0.594 ms | 859 / 17254 | 0.594 ms | 0.018 ms | 0.000 ms | 1120 | 40 |
| apex-recipes | 0.780 ms | 813 / 24060 | 0.350 ms | 0.009 ms | 0.000 ms | 80 | 40 |

Structural reuse is reflected by the delta counters in the reports; the
selected workload’s body-only sequence accepts its same-width deltas without
fallback. WASM internal phase clocks remain zero by design, so its wall-clock
columns are the valid comparison.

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
structural reuse and `1a11a5d` partial-coverage changes preserve sub-millisecond
sustained editing. The canonical integrated host sequence still pays first-body
preparation because its initial layout is marked dirty; the partial skip is
verified at the core boundary and remains a follow-up host-lifecycle opportunity.
NPSP native remains preparation-bound, while NebulaLogger remains comparatively
lowering/binding-bound.

The next evidence gate is allocation/phase attribution inside
`initialize_name_dependencies` (body-name cloning, edge construction,
sort/deduplication and reverse insertion). Compact postings, Rayon, SIMD and
PGO remain research candidates rather than accepted changes: no current profile
justifies a speculative storage rewrite, parallel graph build, SIMD path or PGO
configuration.

## Raw artifacts

- `artifacts/performance/language-server-NPSP-native-1797724735450.json`
- `artifacts/performance/language-server-NPSP-typescript-1797724716078.json`
- `artifacts/performance/language-server-NPSP-wasm-1797724757379.json`
- `artifacts/performance/language-server-NebulaLogger-native-1797724739007.json`
- `artifacts/performance/language-server-NebulaLogger-typescript-1797724719845.json`
- `artifacts/performance/language-server-NebulaLogger-wasm-1797724761803.json`
- `artifacts/performance/language-server-apex-recipes-native-1797724740760.json`
- `artifacts/performance/language-server-apex-recipes-typescript-1797724721880.json`
- `artifacts/performance/language-server-apex-recipes-wasm-1797724764171.json`
- `artifacts/performance/language-server-fflib-apex-common-native-1797724739765.json`
- `artifacts/performance/language-server-fflib-apex-common-typescript-1797724720756.json`
- `artifacts/performance/language-server-fflib-apex-common-wasm-1797724762907.json`
