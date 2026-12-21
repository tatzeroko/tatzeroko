# Rust migration readiness and repository composition

Status: architectural inventory and baseline; no production routing change.

## Repository composition

Counts below use tracked source files on `origin/main` (`84a25e4`) and on
`feat/rust-intelligence-engine-continuation` (`470d945`). Generated files,
dependencies, vendored code, benchmark artifacts, build output, lockfiles,
source maps and coverage output are excluded. Test LOC includes Rust
`tests/`, `benches/`, fuzz targets and files whose path/name identifies them as
tests; package production code excludes those files.

The branch is **128 commits ahead and 0 behind** `origin/main`.

### Totals and language percentages

| Revision | Rust LOC | TypeScript LOC | JavaScript LOC | Total LOC |
|---|---:|---:|---:|---:|
| `origin/main` | 9,624 (15.3%) | 49,560 (78.9%) | 3,598 (5.7%) | 62,782 |
| Current branch | 25,114 (29.8%) | 52,861 (62.8%) | 6,260 (7.4%) | 84,235 |

### Current branch by crate/package

| Component | Rust production | Rust test | TypeScript production | TypeScript test | JavaScript production | JavaScript test |
|---|---:|---:|---:|---:|---:|---:|
| `crates/tatzeroko-core` | 18,739 | 2,686 | — | — | — | — |
| `crates/tatzeroko-node` | 1,869 | — | — | — | — | — |
| `crates/tatzeroko-wasm` | 1,749 | — | — | — | — | — |
| `packages/core` | — | — | 17,936 | 10,733 | — | — |
| `packages/language-server` | — | — | 7,482 | 6,802 | 10 | — |
| `packages/native` | — | — | 1,299 | 1,936 | 332 | — |
| `packages/tatzeroko-vscode` | — | — | 1,594 | 3,003 | 624 | 192 |
| `packages/typescript-plugin` | — | — | 942 | 517 | — | — |
| `scripts` | — | — | — | — | 5,101 | — |
| Root/fuzz Rust and TypeScript | — | 71 | 617 | — | 1 | — |

The branch’s Rust growth is concentrated in `tatzeroko-core`; TypeScript
production LOC changed much less because host integration and the reference
semantic stack remain present.

## Migration inventory

### Rust-authoritative computation

When the experimental native/WASM semantic backend is selected, Rust owns:

- Apex syntax, facts and UTF-16 parsing:
  `crates/tatzeroko-core/src/syntax/`, `facts.rs`, `documents.rs`, `batch.rs`.
- Position-free declarations, body HIR and stable identities:
  `crates/tatzeroko-core/src/semantic.rs`.
- Incremental indexing, dependency invalidation and project visibility:
  `crates/tatzeroko-core/src/semantic_db.rs`.
- Definition, references, hover, source completion and signatures:
  `semantic_db.rs` and its `completion.rs`, `signatures.rs` and `inference.rs`
  modules.
- SOQL and Salesforce metadata resolution:
  `positions/soql.rs` and `semantic_db/metadata.rs`.

### TypeScript-authoritative computation and host work

These remain intentionally TypeScript-owned:

- LSP lifecycle, routing, request scheduling, file watching and workspace
  discovery.
- Native/WASM loading, fallback selection, error reporting and host disposal.
- LWC facts, template completion/hover, named metadata, labels, metadata links
  and SObject/describe indexes.
- Project/package model and Salesforce extension coexistence.
- TypeScript declaration rendering and publication in
  `packages/core/src/typings/` and `packages/language-server/src/workspace/typings.ts`.

### Duplicated implementations

The principal intentional duplication is the TypeScript semantic stack versus
the Rust semantic database:

| Concern | TypeScript | Rust |
|---|---|---|
| Apex facts/declarations | `packages/core/src/apex/facts.ts`, `index/apex-index.ts` | `facts.rs`, `semantic.rs`, `semantic_db.rs` |
| Name/type resolution | `index/infer.ts`, `semantic/resolution.ts` | `semantic_db.rs`, `inference.rs` |
| Definitions/references/hover | `packages/core/src/semantic/` | `WorkspaceIndex` query methods |
| Completion/signatures | `semantic/apex-completion.ts`, `signatures.ts` | `semantic_db/completion.rs`, `signatures.rs` |
| SOQL and positions | `index/soql.ts`, `syntax/positions.ts` | `positions/`, `semantic_db.rs` |
| Metadata representation | `metadata/sobject-index.ts` | `semantic_db/metadata.rs` |

This is not yet safe to delete. Rust completion, references and hover still
have narrower parity; Rust does not answer LWC, named metadata or metadata-link
requests; and TypeScript remains the default/reference backend.

### Removal prerequisites

Before removing legacy TypeScript Apex semantics:

1. Make Rust the default for the covered subsystem only after decision-9
   conformance, unfinished-code, lifecycle, failure/fallback, platform,
   resource and robustness gates pass.
2. Close or explicitly preserve the documented completion, hover, reference
   and SOQL parity gaps.
3. Replace every consumer of `ApexIndex`, `FileResolver`, `soqlAt`, position
   syntax and TypeScript signature logic, including typings and script-import
   descriptions.
4. Prove native/WASM lifecycle and packaged extension behavior.
5. Remove the TypeScript implementation in a separate change; do not combine
   migration and deletion.

## Shared native compute runtime

### Current ownership

- `FactsExtractor` owns a private Rayon pool and custom join handles.
- `SemanticWorkspace` uses Rayon’s process-global pool for E3/E4.
- Multiple extractors/workspaces can therefore oversubscribe.
- Semantic work has no explicit native runtime shutdown owner.

The existing FactsExtractor lifecycle guarantee remains valid. Lifecycle stress
passed 40 process/worker dispose, collection and teardown cycles. It does not
prove semantic global-pool shutdown or concurrent extractor/semantic disposal
races.

### Proposed design

Introduce one `ComputeRuntime` per Node environment and backend kind:

```text
ComputeRuntime
  ├── bounded native Rayon pool
  ├── active-operation guards
  ├── child leases for FactsExtractor and SemanticWorkspace
  ├── closed/shutdown state
  └── explicit pool drop and thread joins
```

Workspace indexes remain workspace-local. The runtime owns only execution and
lifetime. Shutdown is:

1. Mark closed and reject new work.
2. Drain active operations.
3. Drop the pool.
4. Join every started native worker.

Facts extraction and semantic indexing may share this runtime, but they must
not share mutable workspace state. Nested Rayon pools must not be created.
WASM exposes the same lifecycle shape with a serial execution strategy and no
native threads.

This round did not land a partial runtime. A safe implementation must thread a
runtime execution context through semantic indexing and change native
construction/disposal APIs together; implementing only a second semantic pool
would preserve oversubscription and leave addon-unload safety unresolved.
Required gates are concurrent extractor plus semantic work, shutdown races,
forced Node worker termination, multiple workspaces, active-worker accounting,
and native/WASM parity.

## Released baseline

The release is available remotely:

- Git tag: `extension-0.3.2` at `0409576`.
- GitHub release: `Tatzeroko v0.3.2`, published 2026-12-08.
- VSIX asset: `tatzeroko-vscode-0.3.2.vsix`.
- Published npm package:
  `@tatzeroko/language-server@0.3.2`.
- Published tarball:
  `https://registry.npmjs.org/@tatzeroko/language-server/-/language-server-0.3.2.tgz`.

The release worktree was isolated at `0409576`, installed and built without
modifying this worktree. The released language-server package exports only
`startServer`, so the current integrated benchmark harness cannot invoke its
internal workspace service directly. The release’s public core baseline was
measured with the repository’s `core-baseline.mjs`:

| Corpus | Release core resolve | Current core resolve | Release typings | Current typings |
|---|---:|---:|---:|---:|
| NPSP | 1,796 ms | 1,721 ms | 11 ms | 14 ms |
| NebulaLogger | 1,245 ms | 1,013 ms | 2 ms | 2 ms |
| apex-recipes | 42 ms | 44 ms | 0 ms | 1 ms |
| fflib-apex-common | 59 ms | 55 ms | 0 ms | 0 ms |

These are three-run core-baseline medians, not an equivalent native semantic
workload: the release predates the Rust semantic backend and has no native
package. The current integrated TypeScript/native/WASM matrix remains the
canonical backend comparison.

