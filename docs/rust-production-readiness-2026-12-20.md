# Rust semantic production-readiness assessment

Status: **no-go for default promotion**. This records the M4/M5 assessment at
M3 checkpoint `cab0b8f`; it does not change routing or remove the TypeScript
implementation.

## Gate assessment

| Decision-9 gate | Evidence | Status |
| --- | --- | --- |
| Same answers | Native/WASM conformance, pinned corpus tests, operation and edit differentials, and the current differential artifact | **Pass for the accepted scope** |
| Unfinished code | Malformed signature, malformed edit, stale-version and incremental tests; broader damaged-operation sampling remains limited | **Partial** |
| Lifecycle | Native/WASM dispose tests and `lifecycle-stress.mjs`; 210 language-server tests; cancellation, stale-state and fallback recovery | **Pass locally; dedicated server crash/restart harness absent** |
| Platforms | Packaged macOS universal, darwin-arm64 native, WASM and missing-addon fallback suites pass; `vsix-targets.yml` defines Linux, Windows and macOS jobs | **Partial: CI evidence required** |
| Failure | Backend load fallback, injected Rust update failure, disk-index recovery and observable unsupported answers are tested | **Pass for tested failures** |
| Resources | 60 fresh-process trials across four pinned corpora and three backends; proposed budgets evaluated against current HEAD TypeScript | **Fail: native and WASM exceed proposed budgets** |
| Robustness | Malformed-source tests pass; fuzz targets and scheduled workflow exist for lexers, facts and reparsing | **Pending a recorded clean fuzz run** |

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
