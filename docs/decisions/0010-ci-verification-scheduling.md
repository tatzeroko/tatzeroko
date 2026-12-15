# 10. CI verification scheduling: Linux and Windows per change, macOS and platform packaging by dispatch and at release

Status: **accepted** (2026-12-15). Schedules when the platform evidence of
[decision 8](0008-rust-workspace.md) and [decision 9](0009-rust-first-engine.md) is gathered. It changes no
test, no supported platform and no release gate.

## Context

- Every pull request ran both CI and the full platform VSIX matrix. The two do not serialize structurally —
  separate concurrency groups, no dependency between the workflows — but they contend for the same GitHub-hosted
  **macOS arm64** runners, which are capacity-constrained. On 2026-12-15 `rust-bindings (macos-latest)` and
  `Addon darwin-arm64` each waited out the fifteen-minute acquisition window and were cancelled; the jobs'
  annotations read "The job was not acquired by Runner of type hosted even after multiple attempts" and "Due to
  capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times." Every Linux and
  Windows job had passed in 21 seconds to 2 minutes 11 seconds, and `macos-15-intel`, from the unconstrained x64
  pool, passed in 112 seconds. An otherwise verified pull request waited on runner availability.
- The ruleset requires exactly two contexts, `checks` and `vscode`, with strict up-to-date. Failures in the other
  jobs — accuracy, rust, the bindings, the minimum Node and VS Code — left both required contexts green, so the
  required checks did not stand for the whole policy.
- A documentation-only pull request ran every suite, although Biome does not process markdown and nothing in the
  build reads the documentation.

## Decision

- **Per pull request and per push to main, on Linux and Windows:** lint, build, typecheck, unit and isolation
  tests and the packed-package smoke (`build-test`); resolution accuracy on the pinned corpora (`accuracy`); the
  oldest and newest supported Node (`node-minimum`); Rust format, Clippy including wasm32, and Cargo's tests
  (`rust`); both bindings built, conformance-tested, lifecycle-stressed and loaded in VS Code on Ubuntu and
  Windows (`rust-bindings`); the editor suite (`editor`); the oldest supported VS Code (`vscode-minimum`).
- **The required contexts are verdicts over that policy.** `checks` depends on every mandatory job and `vscode`
  on the editor suite; both run `scripts/ci-verdict.mjs`, which fails unless the change classification succeeded
  and every needed job succeeded — or, for a documentation-only pull request, succeeded or was skipped as the
  policy says. A cancelled or unexpectedly skipped job fails the verdict, and a classification that reports
  anything but `code=true`/`code=false` fails closed. No ruleset change is needed: both contexts keep reporting
  in every case, so the required checks cannot go green while a mandatory job is red.
- **`salesforce-native` stays outside the verdict.** It fetches Salesforce's extensions from the Marketplace on
  each run; an outage there must not block a pull request, as before.
- **macOS native verification is `.github/workflows/macos-native.yml`, dispatched by hand** — the former
  `rust-bindings (macos-latest)` job with the same steps. It never blocks a pull request. Dispatch it when a
  change touches the native bindings, and before relying on a native default under decision 9's gates.
- **The platform VSIX matrix is not part of pull request verification.** `vsix-targets.yml` keeps
  `workflow_dispatch`, on any ref, for checking packaging before a merge, and `workflow_call`, the release path.
  Nothing was removed: all eight addons, the universal VSIX, every per-platform install and both Alpine runs
  still build and pass where they run.
- **Documentation-only pull requests verify nothing but themselves.** When every changed file is `*.md` or under
  `docs/**`, the suites are skipped by the `changes` classification while the verdicts still report. A push, a
  dispatch, an empty or unclassifiable diff, or any other file verifies in full.
- **Releases are unchanged and still mandatory.** A tag runs `release.extensions.yml`, which calls
  `vsix-targets.yml`; publishing requires every job of that run to have passed and publishes exactly the files
  it tested, checked against `SHA256SUMS`. The `tested-run` path re-verifies that the earlier run built and
  tested every target before publishing it.

## Where each platform is verified

| Verification | Per pull request and push to main | By dispatch | At a release |
|---|---|---|---|
| Build, unit and isolation tests, accuracy, Rust and wasm, bindings and editor suites, on Linux and Windows | `ci.yml` | — | — |
| macOS arm64: bindings conformance, lifecycle stress, the editor suite with the native build | — | `macos-native.yml` | via the VSIX path: the darwin addons' conformance and the darwin installs' editor suites |
| The eight platform VSIXs and the universal VSIX, packaged, installed and conformance-tested where they run | — | `vsix-targets.yml`, any ref | `release.extensions.yml` → `vsix-targets.yml`, mandatory before publishing |
| Broader checks: other systems, Salesforce's extensions and TypeScript 7 at their current releases | — | `verify.yml` | `verify.yml`, by hand before a release |

## Relation to the reliability gates

Decision 9's gates still require every supported operating system's evidence; only when it is gathered changes.
Gate 4's macOS evidence comes from a dispatched `macos-native.yml` run (and `verify.yml`, and the release's
darwin jobs), recorded in the change that relies on it, instead of from every pull request. Platform support,
the gates and the tests themselves are untouched.
