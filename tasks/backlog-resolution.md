# Backlog resolution cycle

Started 2026-12-26 against `origin/main` at `07f6cdeccc2fb5c842b2c55144657226e7816f98`.
The source worktree that began this cycle was clean on `docs/readme-showcase` at `f92361e`; implementation is in a separate worktree based on the fetched main. The local `main` ref was two commits behind and is not used as the baseline.

## Initial audit

- GitHub: 25 open issues, no implementation PRs open. PR [#330](https://github.com/tatzeroko/tatzeroko/pull/330) is the automated Changesets release PR and must remain unmerged under the release freeze.
- Correctness baseline: `pnpm baseline:compare --base origin/main` compared 77,070 records across NPSP, NebulaLogger, apex-recipes, fflib-apex-common, lwc-recipes, described metadata and the VS Code fixture. The base and working-tree answers matched on every record; these corpora do not contain the reported unpaired-surrogate path case.
- Reference timing from those recordings (single local run; not a stable latency benchmark): NPSP 28.5 s at the base and 26.3 s in the working tree; NebulaLogger 5.76/5.70 s; apex-recipes 1.23/1.22 s; fflib-apex-common 1.65/1.62 s; lwc-recipes 2.03/1.97 s. These whole-recording times include indexing and questions and do not replace the repository benchmark budgets.
- Rust native and WebAssembly semantic binding suites pass after the #302 fix: 62 test files, 1,101 passed, 2 TODO. Full workspace `pnpm test` passes (core 85, language server 401, TypeScript plugin 13, and script tests 9); full `pnpm typecheck`, `pnpm lint`, and `pnpm build` pass. Rust `cargo fmt --all --check`, native and wasm Clippy with warnings denied, and `cargo test --workspace --locked` pass.
- Zero-write contract remains an architectural invariant (decision 2); no runtime file-writing change is in this batch.
- No package, extension, tag or release has been published or created by this cycle.

### Ongoing work found before changes

- `fix/soql-field-references` and `fix/activity-custom-fields` each had staged, uncommitted changes in their own worktrees. Their staged diff is the same #333 Activity-field implementation and tests. They are left untouched. Reconcile with the owner’s active work before implementing #321/#333 here.
- `feat/rust-intelligence-engine` and `feat/rust-intelligence-engine-continuation` contain substantial pushed but unmerged Rust semantic work and a task plan with unfinished query, metadata, incremental and reliability gates. Inspect and reconcile issues #300, #306, #308, #312 and related findings against those branches before duplicating work or changing routing.
- `fix/references-cancellation` and `diag/windows-native-exit` are additional existing engineering branches; retain them and inspect their relevance when reaching reference reliability and lifecycle work.

## Initial issue inventory

Status is relative to this cycle. “Queued” does not mean the issue is confirmed current; recheck each report against current main before implementation.

| Issue | Initial title | Status | Evidence / next step |
|---|---|---|---|
| #335 | Inline single-record SOQL argument has no definition and is missing from references | queued | Reproduce and confirm overload, aggregate and constructor semantics in both bindings |
| #334 | Field references omit report types, reports and record type picklists | queued | Audit supported metadata XML forms and certainty; measure index memory and references |
| #333 | Activity custom fields are not recognised through Task and Event | ongoing outside this worktree | Two staged worktrees contain the same implementation; inspect, validate and reconcile |
| #331 | Apex outline appears twice beside Salesforce Extension Pack 68.20.0 | queued | Reproduce with isolated VS Code profile and pinned extension versions |
| #302 | Engine questions stop Apex when a path holds a lone UTF-16 surrogate | PR #337 open; checks pending | Implementation commit `38568ef`; native/WASM regression added |
| #321 | References of a field miss its SOQL uses and still report complete | ongoing outside this worktree | Existing staged issue worktree; do not duplicate |
| #315 | Parser accepts a local declaration with an empty initializer | queued | Reproduce Rust diagnostic and certainty behavior |
| #312 | Member implementations list unresolved interfaces among outside supertypes | ongoing Rust engine branch | Compare current branch and unfinished Rust semantic work |
| #308 | Outgoing calls: SOSL RETURNING, generic platform constructors and inner-to-outer calls | ongoing Rust engine branch | Check current main and the Rust branch; fix only confirmed issues |
| #306 | Type hierarchy confirms types in an inheritance cycle | ongoing Rust engine branch | Reproduce and inspect cycle handling |
| #300 | Apex access stays undecided for class implementing missing interface | ongoing Rust engine branch | Reproduce and inspect `extends` / `implements` fact provenance |
| #76 | Research: structured, interned Apex type representations | research queued | Inventory current Rust representation and measure costs before proposing a design |
| #75 | Research: precomputed lexical scopes and cached expression inference | research queued | Measure repeated queries and retained-memory/invalidation costs first |
| #48 | Type `@wire` results of Apex methods as `{ data, error }` | queued | Check generated declaration shape, Salesforce types and integration probes |
| #60 | Language server: regular-expression parsing of generated declarations | queued | Replace text round-trip with structured core lookup if contract permits |
| #89 | Document correctness/completeness rules for TypeScript diagnostic reconciliation | queued research | Trace current reconciliation conditions and map each to tests |
| #85 | One tolerant SOQL reader for navigation and type inference | queued research/implementation | Reassess its prior re-scope and current Rust SOQL reader before changing architecture |
| #84 | Replace remaining regular-expression extraction in LWC scripts/templates | queued research | Reproduce remaining misses and benchmark a small reader before implementation |
| #67 | Measure per-request latency, incremental updates and memory in core-baseline time | queued | Reassess against current Rust benchmark scripts and avoid duplicate measurements |
| #123 | TypeScript 7 sometimes does not ask for diagnostics after module creation on disk | queued research | Reassess existing reproduced CI evidence and current TypeScript 7 preview behavior |
| #125 | Investigate filesystem notifications editor does not send and targeted reconciliation | queued research | Reproduce current watcher gap and assess bounded reconciliation |
| #105 | LWC HTML-to-JavaScript definition fails with TypeScript 7 native preview | queued | Current issue has not been reproduced; use isolated editor suite and establish ownership |
| #68 | Release recovery: exercise `tested-run` rejection paths | queued | Add local fixture-based rejection tests; do not publish |
| #65 | Research: bundle extension runtime dependencies | queued research | Measure current VSIX and isolated activation; no packaging change absent evidence/decision |
| #56 | Resolve namespaced Apex module imports in Jest tests | queued | Reproduce with namespaced and unnamespaced modules and apply visibility rules |

## Execution batches

1. Confirmed high-impact engine and compatibility defects: #302; reconcile ongoing #321/#333; then #335 and #334. Keep each PR narrow and shared-root-cause groups explicit.
2. Editor coexistence and parser/call/hierarchy correctness: #331, #315, #300, #306, #308, #312, plus directly found regressions.
3. LWC, generated typings and TypeScript workflows: #48, #56, #60, #84, #89, #105, #123.
4. Filesystem reconciliation, reliability and release recovery: #125, #68; revisit #331/#123 evidence as needed.
5. Research and performance: #65, #67, #75, #76, #85. Research outcomes need reproducible evidence; no architectural decision is implied.

Every issue gets a current-main reproduction or a documented reason it is obsolete, explicit acceptance criteria, regression coverage where appropriate, review, relevant gates, a narrowly scoped PR, and merged/closed evidence before its row is marked resolved. Keep the release freeze in force throughout.

## Current batch

### #302 — lone surrogate in serialized questions

- Root cause: TypeScript `JSON.stringify` escapes unpaired UTF-16 surrogates; serde_json rejects those question strings, and the server treats the engine error as fatal.
- Change: the TypeScript binding sanitizes string values in each question before JSON serialization. Only unpaired UTF-16 surrogates become U+FFFD; valid surrogate pairs and literal backslash text remain unchanged.
- Regression: a `typesNamed` question with a lone surrogate in its caller path, followed by a normal question, runs on native and WebAssembly.
- Verification: native/WASM conformance passed (62 files, 1,101 passed, 2 TODO); full workspace build, tests, typecheck and lint pass; Rust formatting, Clippy and tests pass. `baseline:compare --base origin/main` reports 0 differences over all 77,070 records. A representative serializer loop measured 74–75 ms for 300,000 sanitized serializations versus 12 ms for plain serialization in three local runs, about 0.21 microseconds extra per question. This is a microbenchmark, not an end-to-end request result.
- PR: [#337](https://github.com/tatzeroko/tatzeroko/pull/337), implementation commit `38568ef`; checks are pending. Merge commit: pending.
