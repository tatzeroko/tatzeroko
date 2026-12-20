# Rust semantic production-readiness assessment

Status: **no-go for default promotion**. This records the M4/M5 assessment at
M3 checkpoint `cab0b8f`; it does not change routing or remove the TypeScript
implementation.

## Gate assessment

| Decision-9 gate | Evidence | Status |
| --- | --- | --- |
| Same answers | Native/WASM conformance, pinned corpus tests, operation and edit differentials, and the current differential artifact | **Pass for the accepted scope** |
| Unfinished code | Malformed signature, malformed edit, stale-version and incremental tests; broader damaged-operation sampling remains limited | **Partial** |
| Lifecycle | Native/WASM dispose tests and `lifecycle-stress.mjs`; repeated process/worker lifecycle passes | **Pass locally; cross-platform pending** |
| Platforms | Packaged macOS universal, darwin-arm64 native, WASM and missing-addon fallback suites pass; `vsix-targets.yml` defines Linux, Windows and macOS jobs | **Partial: CI evidence required** |
| Failure | Backend load fallback, injected Rust update failure, disk-index recovery and observable unsupported answers are tested | **Pass for tested failures** |
| Resources | 60 fresh-process trials across four pinned corpora and three backends; latency, RSS and retained Rust capacity are recorded | **Partial: no approved production budgets** |
| Robustness | Malformed-source tests pass; fuzz targets and scheduled workflow exist for lexers, facts and reparsing | **Pending a recorded clean fuzz run** |

## M4 assessment

M4 is **not closed**. The current performance checkpoint is good regression
evidence: it records a TypeScript control and native/WASM measurements for
startup, indexing, body and structural edits, edit-to-query latency, sustained
edits, RSS and retained capacity. Rust is not required to win every column, and
speculative storage, SIMD, PGO and scheduler work remains deferred. However,
the repository has not approved executable production budgets for latency,
memory, responsiveness or retained capacity. Measurements alone cannot make
the Decision-9 resource gate green.

The remaining no-go items are evidence availability, not a request for
exploratory optimization:

1. Define and approve production resource budgets, then run the acceptance
   check against them. The budgets must allow justified slower columns rather
   than require Rust to win every benchmark.
2. Run the packaged VS Code matrix on the supported Linux and Windows runners
   and retain its artifacts.
3. Run the scheduled fuzz workflow to completion and retain a clean result.
4. Extend the malformed/incremental matrix only where the promotion owner
   requires evidence for a supported operation.

## Packaged verification completed here

The following packaged VSIX runs passed in the isolated VS Code harness on
darwin-arm64, VS Code `1.151.1`:

- universal VSIX with the WASM backend: 4 tests;
- darwin-arm64 VSIX with the native backend: 4 tests;
- universal VSIX with the native addon absent: 2 tests, including visible
  fallback to WASM.

The package was built from `cab0b8f` with version `0.3.2`. The universal and
darwin-arm64 package manifests and checksums are generated beside the local
artifacts and are not release artifacts.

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
blockers are missing approved resource budgets, current-HEAD cross-platform
packaged evidence, and a recorded clean fuzz run; no default-routing change is
included in this checkpoint.
