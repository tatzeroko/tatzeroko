# Rust declaration ownership checkpoint: 2026-12-19

## Accepted milestone

Rust now owns the Apex declaration inputs used by Rust-backed declaration
generation:

- importable Apex methods are projected directly from Rust;
- resolved Apex types, members, modifiers, parameters and supertypes are
  projected directly from Rust;
- member UTF-16 offsets are retained in the projection;
- `@AuraEnabled` line, column and JSDoc text are retained for source maps and
  declaration rendering.

The TypeScript host still owns declaration rendering, source-map encoding,
LWC, metadata and TypeScript 7 integration. Rust projections are ephemeral;
they do not create a second persistent host-side Apex facts index.

## Ownership gate

When the Rust semantic workspace is active:

- Apex files update Rust only;
- the TypeScript workspace still updates non-Apex indexes;
- declaration generation does not receive the TypeScript Apex index;
- `duplicateApexIndexing` is false.

If Rust initialization or updates fail, the existing TypeScript Apex fallback
remains available and the status records the failure.

## Evidence

- Rust workspace tests and clippy pass.
- Native/WASM conformance passes: 163 tests.
- Language-server tests pass: 202 tests.
- Native/WASM declaration parity covers documentation, source maps, LWC module
  preservation, body edits and signature edits.
- Rust-native isolated VS Code suite passes: 4 tests.
- Lifecycle stress passes for addon and worker disposal.

## Remaining gates

The duplicate-index gate is now green for Rust-backed mode, but production
routing remains unchanged. Before any default-backend or release decision:

- rerun four-corpus declaration/source-map differentials and equivalent
  TypeScript/native/WASM benchmarks;
- record retained Rust capacity and process RSS after Apex host-index removal;
- exercise TypeScript 7 snapshot recovery, malformed edits and file
  add/remove sequences against the authoritative Rust declaration path;
- keep unsupported Rust semantic requests observable and do not add speculative
  receiver/scope behavior without a concrete corpus reproduction.

## Continuation gate: 2026-12-21

The Rust-default editor gate now passes 21/21. Rust owns Apex member
completion, metadata-backed member completion and field definitions, source
declaration identity, and cross-project reference search. The host remains
intentionally responsible for converting org-schema provenance into
`tatzeroko-org:` documents and for the existing TypeScript fallback when Rust
initialization or updates fail; it no longer supplies Apex member items or
merges them into Rust results.

The pinned Rust toolchain remains `1.100.1` in `rust-toolchain.toml`.
Verification completed for the continuation:

- language-server tests: 219 passed;
- Rust core tests: 197 unit tests plus conformance/property suites passed;
- native/WASM conformance: 185 tests passed;
- lifecycle stress: addon and worker teardown passed;
- Rust-native, Rust-WASM and universal VSIX TypeScript-fallback editor
  matrices passed;
- default Rust editor integration: 21/21 passed.

The release stop condition is unchanged: run the corpus differential,
retained-capacity/RSS measurement and malformed-edit/file-lifecycle checks
before removing the remaining TypeScript fallback.

## Internal promotion: 2026-12-21

The migration branch now defaults Apex facts extraction to native Rust, with
the existing native-to-WASM load fallback and observable TypeScript recovery.
The VS Code setting and language-server default agree. Rust-backed query
routing no longer falls through to the legacy Apex query implementation when
Rust returns no answer; metadata provenance conversion and non-Apex/LWC host
queries remain intentionally TypeScript-owned.

This batch removed the redundant Rust-mode query fallback (4 production lines)
and changed no public release behavior. The legacy TypeScript Apex
implementation remains present as an explicit reference/recovery path for the
next removal batch. Its historical tests and differential fixtures remain
unchanged.

## Rust workspace verification

Direct `cargo test --workspace --locked` remains unable to link
`tatzeroko-node` on this macOS host because Cargo's test harness does not link
the Node-API symbols supplied by the addon build environment. The complete
local procedure is therefore:

1. `cargo test --workspace --exclude tatzeroko-node --locked` for core,
   WASM and all Rust conformance/property tests;
2. `pnpm -C packages/native build:rust` for the locked native addon and WASM
   artifacts;
3. `pnpm -C packages/native test:conformance` for both bindings;
4. `node packages/native/scripts/lifecycle-stress.mjs` for process and worker
   teardown.

The CI `cargo test --workspace --locked` job remains the complete Linux
workspace check; no source workaround was added for the macOS linker failure.
