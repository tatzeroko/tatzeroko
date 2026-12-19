# Syntax-delta integrated benchmark checkpoint: 2026-12-19

This checkpoint measures five fresh Node processes per cell on macOS
`darwin-arm64`, Node `v24.22.1`, across four pinned Apex corpora. The workload
uses the real language-server service and supplies `DocumentVersion.changes`
from UTF-16 single-range edits. Native and WASM use their Apex document stores
and Rust semantic backends; TypeScript remains the reference baseline.

The reported p95 below is the maximum of five isolated trials. RSS is the
in-process `resourceUsage` peak companion; independent `/usr/bin/time -l`
measurements were not collected for this run. Retained capacity is Rust-owned.

| Corpus | Backend | Init median ms | Index median ms | First edit median / p95 ms | Sustained median / p95 ms | Warm queries median ms | Peak RSS MiB | Retained MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fflib-apex-common | TypeScript | 22.2 | 22 | 1.08 / 1.17 | 0.3413 / 0.4306 | 17.51 | 112.2 | — |
| fflib-apex-common | Native | 21.3 | 21 | 3.10 / 3.52 | 0.3984 / 0.4138 | 11.28 | 98.7 | 7.0 |
| fflib-apex-common | WASM | 44.6 | 45 | 5.46 / 6.22 | 0.7662 / 0.8115 | 21.55 | 125.2 | 5.6 |
| apex-recipes | TypeScript | 88.3 | 88 | 0.46 / 0.54 | 0.0816 / 0.0901 | 6.56 | 119.6 | — |
| apex-recipes | Native | 86.2 | 86 | 2.45 / 2.71 | 0.1223 / 0.1375 | 3.58 | 101.7 | 7.4 |
| apex-recipes | WASM | 85.0 | 85 | 4.57 / 5.07 | 0.1678 / 0.1741 | 6.34 | 126.4 | 5.9 |
| NebulaLogger | TypeScript | 260.7 | 261 | 8.09 / 8.72 | 0.0247 / 0.0361 | 5.03 | 186.5 | — |
| NebulaLogger | Native | 288.5 | 288 | 43.98 / 45.84 | 0.0507 / 0.0628 | 4.27 | 197.5 | 37.5 |
| NebulaLogger | WASM | 342.2 | 342 | 60.46 / 69.58 | 0.1021 / 0.1148 | 6.56 | 207.6 | 32.0 |
| NPSP | TypeScript | 654.2 | 654 | 1.39 / 1.74 | 0.0674 / 0.0785 | 13.43 | 339.4 | — |
| NPSP | Native | 695.1 | 695 | 21.95 / 26.79 | 0.0697 / 0.0726 | 11.70 | 454.1 | 146.0 |
| NPSP | WASM | 969.8 | 970 | 42.97 / 48.75 | 0.1342 / 0.1692 | 16.83 | 451.9 | 121.0 |

## Delta selection

Each Rust cell ran 39 same-width body replacements and two width-changing
insert/delete edits after the initial open. The final run reported:

| Corpus | Native attempted/accepted | WASM attempted/accepted | Reused bodies per run | Width accepted |
| --- | ---: | ---: | ---: | ---: |
| fflib-apex-common | 39/39 | 39/39 | 1,092 | 2/2 |
| apex-recipes | 39/39 | 39/39 | 78 | 2/2 |
| NebulaLogger | 39/39 | 39/39 | 39 | 2/2 |
| NPSP | 39/39 | 39/39 | 234 | 2/2 |

No delta fallback occurred in the final selected body workload. Signature,
structural, malformed and full-document edits remain on the ordinary full
update path. Exact query manifests were checked before timed workloads, and
Rust focused tests compare incremental snapshots and shifted definition
positions against fresh lowering.

## Interpretation

Compared with the pre-delta ownership checkpoint in
`docs/rust-ownership-benchmark-2026-12-19.md`, cold indexing and retained
capacity remain in the same broad range. Sustained body edits now exercise the
actual delta path; their host latency remains close to the TypeScript baseline,
while first edits remain dominated by Rust lowering and dependency preparation.
For the final native run, first-edit phase medians were approximately:

- NPSP: lowering `1.79 ms`, dependency preparation `18.44 ms`;
- NebulaLogger: lowering `25.83 ms`, dependency preparation `4.53 ms`;
- fflib-apex-common: lowering `1.09 ms`, dependency preparation `0.86 ms`;
- apex-recipes: lowering `0.61 ms`, dependency preparation `1.15 ms`.

WASM phase clocks intentionally remain zero because the core crate does not use
a wall-clock API on `wasm32`; wall-time distributions remain measurable.

The first benchmark attempt omitted `DocumentVersion.changes` and therefore
measured full updates. That result is retained only as a startup/index/query
baseline, not as delta evidence. The corrected harness is now the canonical
workload.

The language-server benchmark now separately accumulates Apex document-store
change application time. A fresh five-trial NebulaLogger native smoke run
reported a median of approximately `3.91 ms` for that phase, alongside
approximately `19.86 ms` semantic lowering and `3.66 ms` dependency
preparation. This attribution is diagnostic only; the benchmark still reports
the end-to-end edit wall time as the acceptance metric.

## Width-changing reuse decision

`BodyHir` is position-independent. The missing piece was the separate
`BodyPositions` table and declaration positions. The accepted narrow solution
recomputes declaration positions from the new parse when the UTF-8 or UTF-16
width changes, lowers only the affected body, and translates every retained
body position after the reparsed region by the UTF-16 suffix delta. It shifts
body ranges, token offsets, expression and statement ranges, name offsets,
local offsets, and rebuilds the ordered body index.

Overflow, changed declaration items, full reparses, malformed syntax and
ambiguous ownership still fall back. Manual offset shifting without updating
all parallel position arrays was rejected as unsafe.

## Follow-up instrumentation

The semantic update report now includes the number of bodies visited and
conservative edges installed by deferred dependency preparation. A corrected
NPSP smoke run measured **14,760 bodies** and **451,022 edges** prepared during
approximately **14.3 ms** of first-edit preparation. This confirms that the
remaining cost is a global body/name-edge construction pass, not invalidation
or dependency refresh.

Balanced malformed block edits now fall back whenever the reparsed block has
any parser error, not only a missing closing brace. Regression coverage also
includes positive-width insertion, negative-width deletion, multiple later
bodies, and an astral character whose UTF-16 shift is two code units.
