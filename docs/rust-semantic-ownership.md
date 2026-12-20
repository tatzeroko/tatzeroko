# Semantic ownership after M2

This inventory records the M3 boundary. It distinguishes semantic computation
that Rust owns from TypeScript host work and from the retained TypeScript
reference implementation. The reference implementation remains until the
promotion and deletion gates; retaining it is not permission to route Rust
requests through it.

## Rust-owned Apex queries

When the Rust semantic backend is selected, these answers come from the native
or WebAssembly workspace:

- Apex declarations, bodies, scopes, receivers and overload selection
- definitions, references, source hover, completion and signature help
- SOQL placement, object/field/relationship resolution and metadata hover
- source and metadata invalidation for fresh and incremental updates
- Apex declaration projections used by generated typings
- importable `@AuraEnabled` Apex method projections

`packages/language-server/src/workspace/queries.ts` is the adapter boundary. It
converts Rust results to LSP/core shapes, but does not recompute the Apex
answer. Its LWC reference adapter uses Rust method identities and the
TypeScript-owned LWC index, rather than invoking the legacy Apex resolver.
`packages/language-server/src/workspace/rust-semantic.ts` owns binding
lifetime, updates, metadata snapshots and failure accounting.

## TypeScript-owned host responsibilities

These remain in TypeScript by design:

- workspace discovery, file access, open-document versions and scheduling
- native/WASM loading, fallback, disposal and status reporting
- LSP routing, cancellation and result conversion
- LWC/template completion, hover and cross-language module publication
- named metadata, labels, links and schema-index ownership
- declaration rendering, source maps and in-memory publication
- Salesforce metadata fetching, validation and snapshot provenance

The host may pass metadata and layout facts to Rust; it does not move network,
filesystem or editor lifecycle concerns into the Rust crate.

## Retained reference implementation

The following TypeScript modules are reference/fallback code in M3, not Rust
production consumers:

- `packages/core/src/index/apex-index.ts`
- `packages/core/src/index/infer.ts` (`FileResolver`)
- `packages/core/src/index/soql.ts` (`soqlAt`)
- `packages/core/src/syntax/positions.ts`
- `packages/core/src/semantic/apex-completion.ts`
- `packages/core/src/semantic/signatures.ts`
- Apex branches of `semantic/resolution.ts`, `semantic/hovers.ts` and
  `semantic/references.ts`

They remain required by the TypeScript backend, differential or accuracy
harnesses, and unit tests. Deleting them is an M6 change after the promotion
gate, not an M3 cleanup.

## Deferred rather than silently waived

- Platform method signature help and platform declaration locations are not
  fabricated. The current TypeScript contract intentionally returns no
  platform signature, and Rust keeps the same unsupported result.
- LWC, named metadata, links and generated declaration rendering are not
  reimplemented in Rust.
- Unsupported or ambiguous metadata, polymorphic relationship paths and
  damaged source return unknown/empty answers rather than guessed targets.

Every retained legacy call site must therefore be one of: TypeScript fallback,
differential/reference tooling, unit-test coverage, or an intentional host
adapter.
