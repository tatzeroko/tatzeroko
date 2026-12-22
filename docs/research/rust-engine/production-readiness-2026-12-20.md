# Rust semantic production-readiness assessment

Status: **no-go for default promotion**. This records the M4/M5 assessment at
M3 checkpoint `cab0b8f`; it does not change routing or remove the TypeScript
implementation.

## Gate assessment

| Decision-9 gate | Evidence | Status |
| --- | --- | --- |
| Same answers | Native/WASM conformance, pinned corpus tests, operation and edit differentials, and the current differential artifact | **Pass for the accepted scope** |
| Unfinished code | Malformed signature, malformed edit, stale-version and incremental tests; broader damaged-operation sampling remains limited | **Partial** |
| Lifecycle | Native/WASM dispose tests and `lifecycle-stress.mjs`; 211 language-server tests; cancellation, stale-state, fallback and crash/restart recovery | **Pass locally; cross-platform lifecycle remains CI evidence** |
| Platforms | Packaged macOS universal, darwin-arm64 native, WASM and missing-addon fallback suites pass; Linux and Windows target editor jobs pass on the final candidate | **Pass for verified platforms** |
| Failure | Backend load fallback, injected Rust update failure, disk-index recovery and observable unsupported answers are tested | **Pass for tested failures** |
| Resources | 60 fresh-process trials across four pinned corpora and three backends; proposed budgets evaluated against current HEAD TypeScript | **Fail: native and WASM exceed proposed budgets** |
| Robustness | Malformed-source tests plus current-HEAD fuzz runs for lexers, facts and reparsing | **Pass for the existing parser fuzz scope** |

## M4 assessment

M4 is **not closed**. The proposed budgets were evaluated literally against the
current integrated TypeScript control. The released v0.3.2 artifact has only a
comparable core baseline, because it predates the integrated Rust semantic
backend; an equivalent release semantic baseline cannot be fabricated.

Native passes cold initialization and warm-query limits, but fails the
edit-to-query 2x limit on NPSP (2.27x), NebulaLogger (2.62x) and apex-recipes
(2.34x), and fails NPSP RSS (+36.6% versus the 25% limit). WASM fails cold
initialization on all corpora, warm-query limits on three corpora,
edit-to-query's 2x limit on all corpora, and NPSP RSS (+31.0%). Both backends
remain below 100 ms for the measured edit-to-query p95 values, but that does
not waive the separate 2x condition.

The 2x ratio is sensitive to very small baselines, but it is retained
unchanged for this decision because the requested budget must not be silently
relaxed. No-unbounded-growth evidence is provisional: the current 20-edit
churn series shows bounded owned-capacity changes, not a long-duration proof.
Speculative storage, SIMD, PGO and scheduler work remains deferred.

The remaining no-go items are evidence availability, not a request for
exploratory optimization:

1. Resolve the native/WASM performance failures against an explicitly approved
   budget; do not promote while the proposed budgets fail.
2. Extend the malformed/incremental matrix only where the promotion owner
   requires evidence for a supported operation.

## Fuzz evidence

The existing three fuzz targets were run on current HEAD `6e6781c` for 60
seconds each with `-max_len=65536`, seeded from the pinned Apex conformance
files:

| Target | Seed | Iterations | Final coverage | Final corpus |
| --- | ---: | ---: | ---: | ---: |
| `lexers` | 1749354227 | 1,871,846 | `cov 517`, `ft 2507` | 702 files / 210 KiB |
| `facts` | 1817585688 | 392,814 | `cov 4270`, `ft 18070` | 3,088 files / 1,481 KiB |
| `reparse` | 1889735300 | 554,566 | `cov 3887`, `ft 19804` | 3,592 files / 1,911 KiB |

Wall times were 79.49 seconds, 62.12 seconds and 61.70 seconds respectively.
All targets exited successfully with no crashes, assertions, sanitizer reports
or artifacts. Generated corpus files were removed after the run.

## Packaged verification completed here

The following packaged VSIX runs passed in the isolated VS Code harness on
darwin-arm64, VS Code `1.151.1`:

- universal VSIX with the WASM backend: 4 tests;
- darwin-arm64 VSIX with the native backend: 4 tests;
- universal VSIX with the native addon absent: 2 tests, including visible
  fallback to WASM.

The local package was built from `cab0b8f` with version `0.3.2`. The universal
and darwin-arm64 package manifests and checksums are generated beside the local
artifacts and are not release artifacts. The final candidate was verified by
GitHub Actions run
[`50675677199`](https://github.com/tatzeroko/tatzeroko/actions/runs/50675677199)
at `0ad055c`. Linux x64 (`156370523046`), Linux ARM64 (`156370523024`),
Windows x64 (`156370523032`) and Windows ARM64 (`156370523027`) editor jobs
all passed.

The target VSIX hashes were:

```text
linux-arm64  40cce91cb0d6833fb2e3ba696294b4d779e5087ef891e636d51be38b42a7416c
linux-x64    c9f2153433e56fc1abdfcddddd13b8aa2c5fb6c68cab8303e507221928952758
win32-arm64  31a0aefac47cc47c4b7a975ea3a65dbc4f29ccf073c138d2b0ce7e221afa018
win32-x64    4b639bef10f43453dcd33d1edebfab44f8eea0cbf5034527e3b658dcb863e0b7
```

## Focused production acceptance assessment

### Native primary backend

Native is the only backend that passes the proposed cold-initialization and
warm-query limits in the current integrated TypeScript comparison. It still
fails the proposed edit-to-query and RSS limits, so it is not acceptable as a
default backend.

### WASM fallback backend

WASM must provide portability and fallback correctness; it is not required to
match native. It remains unacceptable as a fallback under the proposed
performance criteria because cold initialization fails on all four corpora,
warm-query p95 fails on three, edit-to-query exceeds 2x on all four, and NPSP
RSS exceeds the 25% limit.

The following values are p95 milliseconds unless marked RSS. Each Rust value
is shown beside the current integrated TypeScript control. “First edit” is the
body-edit-to-query path; structural edits and sustained same-width edits are
separate columns. Warm query is the benchmark's warm batch.

| Corpus/backend | Init | Warm query | First edit→query | Structural edit→query | Sustained edit | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| NPSP / TypeScript | 511.288 | 12.719 | 22.647 | 19.381 | 0.062 | 333.0 |
| NPSP / native | 553.644 | 11.757 | 33.461 | 43.939 | 0.068 | 454.9 |
| NPSP / WASM | 788.673 | 15.672 | 39.995 | 77.486 | 0.126 | 436.3 |
| NebulaLogger / TypeScript | 150.584 | 4.015 | 4.571 | 11.262 | 0.021 | 184.3 |
| NebulaLogger / native | 177.531 | 3.083 | 4.461 | 29.542 | 0.047 | 191.7 |
| NebulaLogger / WASM | 235.154 | 5.628 | 6.926 | 43.473 | 0.091 | 195.8 |
| fflib / TypeScript | 14.432 | 12.694 | 1.582 | 1.174 | 0.264 | 112.6 |
| fflib / native | 14.457 | 8.844 | 2.192 | 2.170 | 0.262 | 97.8 |
| fflib / WASM | 32.232 | 15.348 | 5.076 | 3.740 | 0.500 | 115.1 |
| apex-recipes / TypeScript | 32.818 | 3.950 | 1.518 | 1.104 | 0.070 | 119.8 |
| apex-recipes / native | 34.338 | 2.435 | 2.230 | 2.588 | 0.099 | 101.2 |
| apex-recipes / WASM | 54.694 | 4.235 | 3.839 | 4.688 | 0.120 | 116.1 |

### Resource ownership and blockers

Rust-backed mode still retains TypeScript state for the host workspace model,
LWC/template indexes, named metadata, links, schema indexes, declaration
rendering, source maps, TypeScript 7 publication, fallback behavior and
differential/reference tooling. The TypeScript semantic workspace and Apex
facts/document fallback also remain available where configured or required.

Those retained structures are measured overhead only where the benchmark
reports it; their removal is not a measured saving. Any memory or latency
improvement from deleting legacy Apex computation is hypothetical until a
separate, authorized deletion change is benchmarked.

The smallest concrete native blockers already identified by profiling are:

1. NPSP remains preparation-bound in the populated-layout path.
2. NebulaLogger remains comparatively lowering/binding-bound.
3. The next measured phase boundary is
   `initialize_name_dependencies`: body-name cloning, edge construction,
   sorting/deduplication and reverse insertion.

These are existing profiling conclusions, not a request to start a new
optimization campaign. Compact postings, parallel graph construction, SIMD,
PGO and scheduler changes remain explicitly deferred.

### Release baseline

v0.3.2 cannot provide a comparable end-user language-server semantic baseline:
it predates the Rust semantic backend and exposes only the public server
entrypoint. Its available core-resolve measurements are useful historical
context, but they are not equivalent to the integrated init/query/edit/RSS
workload above.

## Differential-only TypeScript answers

The current 47,525-query artifact reports 306 TypeScript-only answers:

| Classification | Count | Treatment |
| --- | ---: | --- |
| Nested type, enum or static syntax | 194 | Accepted as an unresolved parity class; add only with concrete reproductions |
| Platform or metadata | 102 | Not an accepted Rust gap by itself; split host-fed metadata from intentionally unsupported platform locations/signatures before promotion |
| Receiver, inference or scope | 10 | Accepted only as an explicitly tracked parity class; add targeted cases before claiming coverage |
| Source member or inheritance | 0 | No current sampled blocker |

There are zero conflicting answers, 95 TypeScript-ambiguous answers and two
Rust-only answers in that artifact. These are sampled member-access results, not
proof that TypeScript is correct. Platform declarations and signatures remain
intentionally unsupported because the current TypeScript contract does not
provide them; Rust must not fabricate them.

## Promotion proposal and rollback

Promotion remains a separate, explicitly authorized change. The intended
sequence is:

1. Land the missing Linux/Windows packaged and fuzz evidence.
2. Promote only the covered Apex semantic backend default, with native first,
   WASM fallback and observable TypeScript fallback on load/runtime failure.
3. Keep the old TypeScript implementation during a stabilization window.
4. Roll back by restoring the backend default to `typescript`; no data or
   workspace files are written by either path.
5. Consider legacy deletion only in a later, separate change.

The current recommendation is therefore **do not promote**. The concrete
blockers are the failed native/WASM resource budgets and current-HEAD
cross-platform packaged evidence; the parser fuzz gate is now green for its
existing scope. No default-routing change is included in this checkpoint.
