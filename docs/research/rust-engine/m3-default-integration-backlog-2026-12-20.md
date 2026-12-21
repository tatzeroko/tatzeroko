# M3 Rust-default integration backlog

M3 is reopened on the migration branch. The recoverable dual-engine tag
`rust-dual-engine-c15a5e9` remains unchanged. Public production and release
acceptance remain blocked by the existing performance budgets.

The Rust-default VS Code run reproduced nine failures. The following
classification records the responsible seam without weakening the existing
assertions:

| Failures | Classification | Root cause / owner | State |
| --- | --- | --- | --- |
| SOQL objects and fields; relationship/subqueries; Apex members; completion toggle | Missing semantic functionality / Rust query adapter | Rust completion answers do not yet cover the complete SOQL and source-member contexts exercised by the VS Code fixture. The query adapter correctly routes to Rust and does not fabricate TypeScript answers. | Open |
| Exact virtual Apex types | Incomplete consumer migration | Rust declaration projection does not yet preserve all TypeScript virtual-file diagnostic semantics. Annotation normalization was added, but the VS Code fixture still exposes two unused `@ts-expect-error` diagnostics. | Open |
| Bound and unbound org schema completion | Lifecycle/integration defect | The connected-schema update reaches the host service, but the Rust completion path does not expose the refreshed snapshot through the existing editor flow. Isolated native/WASM service coverage passes; the remaining defect is in the end-to-end consumer/lifecycle path. | Open |
| Cross-project references | Incomplete consumer migration | The Rust reference query is used directly and does not reproduce the host's declared cross-project dependency reference routing. | Open |
| `Files: … apex` status accounting | Lifecycle/integration defect | Rust-owned Apex files were omitted from the TypeScript host path set. Rust-owned paths are now tracked separately and included in status/lifecycle accounting. | Fixed; regression passed |

## Corrections in this batch

- Rust-owned Apex paths are retained in workspace state for status and removed
  when files or folders leave the workspace.
- Rust declaration annotations are normalized before virtual TypeScript
  publication.
- Native/WASM language-server regressions cover virtual type shape and schema
  bind/unbind behavior.

The full Rust-default suite is not yet green, so internal promotion and legacy
removal remain gated. No performance optimization has started.
