# Rust Apex ownership evidence: 2026-12-19

This report records one fresh-process run per corpus/backend on macOS
`darwin-arm64`, Node `v24.22.1`, at `e066f28`. The harness was
`scripts/language-server-benchmark.mjs`; each run exercised startup, indexing,
warm queries, large and semantic edits, 40 sustained edits, cross-package
edits, metadata replacement/removal and close/reopen lifecycle. OS peak RSS
was captured with `/usr/bin/time -l`.

Times are milliseconds. Memory is MiB. `retained` is Rust-owned retained
capacity; it is intentionally absent for TypeScript.

| Corpus | Backend | Init | Index | Warm | Semantic / restore | Sustained median | Indexed / peak RSS | Retained |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| apex-recipes | TypeScript | 35.0 | 35 | 4.10 | 0.34 / 0.38 | 0.027 | 94.8 / 119.1 | — |
| apex-recipes | Native | 39.4 | 39 | 2.61 | 7.84 / 5.29 | 0.021 | 94.9 / 103.0 | 8.8 |
| apex-recipes | WASM | 53.6 | 54 | 4.31 | 15.20 / 9.33 | 0.036 | 103.5 / 114.3 | 6.7 |
| fflib-apex-common | TypeScript | 14.7 | 15 | 12.55 | 0.66 / 0.57 | 0.195 | 88.6 / 111.7 | — |
| fflib-apex-common | Native | 14.4 | 14 | 9.10 | 9.55 / 7.53 | 0.196 | 88.4 / 98.4 | 8.1 |
| fflib-apex-common | WASM | 30.6 | 31 | 16.65 | 17.78 / 14.05 | 0.364 | 104.1 / 116.5 | 6.2 |
| NebulaLogger | TypeScript | 159.5 | 159 | 4.43 | 6.89 / 6.05 | 0.016 | 131.1 / 184.5 | — |
| NebulaLogger | Native | 210.3 | 210 | 3.09 | 440.09 / 432.00 | 0.011 | 160.1 / 221.5 | 52.3 |
| NebulaLogger | WASM | 242.0 | 242 | 5.49 | 810.98 / 785.17 | 0.015 | 161.1 / 209.7 | 40.0 |
| NPSP | TypeScript | 483.6 | 484 | 12.06 | 1.26 / 1.23 | 0.044 | 292.3 / 333.4 | — |
| NPSP | Native | 564.5 | 564 | 10.23 | 64.19 / 14.41 | 0.048 | 368.4 / 484.2 | 171.9 |
| NPSP | WASM | 796.9 | 797 | 14.84 | 155.53 / 25.87 | 0.084 | 374.7 / 446.8 | 134.6 |

Relative to the TypeScript row for the same corpus (`(backend - TS) / TS`):

| Corpus | Backend | Init | Index | Warm | Semantic / restore | Sustained median | Indexed RSS / peak RSS |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| apex-recipes | Native | +12.6% | +11.4% | -36.3% | +2,205.9% / +1,292.1% | -22.2% | +0.1% / -13.5% |
| apex-recipes | WASM | +53.1% | +54.3% | +5.1% | +4,370.6% / +2,355.3% | +33.3% | +9.2% / -4.0% |
| fflib-apex-common | Native | -2.0% | -6.7% | -27.5% | +1,347.0% / +1,221.1% | +0.5% | -0.2% / -11.9% |
| fflib-apex-common | WASM | +108.2% | +106.7% | +32.7% | +2,593.9% / +2,364.9% | +86.7% | +17.5% / +4.3% |
| NebulaLogger | Native | +31.8% | +32.1% | -30.2% | +6,287.4% / +7,040.5% | -31.3% | +22.1% / +20.1% |
| NebulaLogger | WASM | +51.7% | +52.2% | +23.9% | +11,670.4% / +12,878.0% | -6.3% | +22.9% / +13.7% |
| NPSP | Native | +16.7% | +16.5% | -15.2% | +4,994.4% / +1,071.5% | +9.1% | +26.0% / +45.2% |
| NPSP | WASM | +64.8% | +64.7% | +23.1% | +12,243.7% / +2,003.3% | +90.9% | +28.2% / +34.0% |

Rust retained capacity has no TypeScript denominator. Absolute retained capacity
is therefore the relevant comparison: native is 8.1–171.9 MiB and WASM is
6.2–134.6 MiB across these runs.

The indexed RSS and final process RSS are reported by the harness; peak RSS is
the independent OS measurement. Native/WASM Rust-backed runs report
`duplicateApexIndexing: false` in all twelve reports. The TypeScript rows also
report false because no Rust workspace is selected.

## Differential and edit evidence

The post-`e066f28` source-member differential sampled all four pinned corpora:

| Corpus | Queries | Exact | TypeScript-only | Rust-only | Different |
| --- | ---: | ---: | ---: | ---: | ---: |
| NPSP | 36,676 | 15,895 | 188 | 2 | 0 |
| NebulaLogger | 6,460 | 2,073 | 104 | 0 | 0 |
| fflib-apex-common | 1,021 | 337 | 5 | 0 | 0 |
| apex-recipes | 3,368 | 837 | 9 | 0 | 0 |

The TypeScript-only cases classify as platform/metadata, nested
type/enum/static, or receiver/inference/scope gaps. No concrete
receiver/scope case produced a differing answer. Native and WASM incremental
source/metadata edit differentials both passed.

## Lifecycle verification

- Rust language-server integration: 206 tests, including native and WASM
  workspace-folder removal/addition and injected Rust update failure recovery.
- Native/WASM conformance: 163 tests.
- Full language-server suite before this lifecycle change: 202 tests.
- Rust-backed benchmark lifecycle covered close/reopen, cross-package edits,
  metadata replacement/removal and repeated semantic edits.
- Workspace-folder changes now remove removed Apex files from Rust and refresh
  its project layout.
- Replacing a schema snapshot removes the previous Rust metadata objects before
  applying the new snapshot.
- A Rust update failure disables that Rust workspace, schedules a full rescan,
  and prevents queries from routing to a disposed workspace.

This is evidence for the ownership gate, not a release recommendation:
production routing remains unchanged, and repeated benchmark rounds plus
TS7/source-map corpus parity remain release gates.
