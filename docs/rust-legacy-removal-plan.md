# Legacy TypeScript semantic removal plan

This is an internal migration-branch plan. Rust is promoted as the extension's
internal default for Apex facts and covered semantic queries, but public
production and release acceptance remain blocked by the failed performance
budgets in `docs/rust-production-readiness-2026-12-20.md`. The TypeScript
implementation remains an explicit reference/recovery path until the consumer
proof below is complete; no module is deleted without that proof.

## Removable only after promotion and consumer proof

These are computational Apex implementations, and may be removed only after a
consumer inventory proves that the promoted Rust path, the adopted feature
scope and every supported fallback no longer require them:

- `packages/core/src/index/apex-index.ts`
- `packages/core/src/index/infer.ts` and `FileResolver`
- `packages/core/src/index/soql.ts` and `soqlAt`
- `packages/core/src/syntax/positions.ts`
- `packages/core/src/semantic/apex-completion.ts`
- `packages/core/src/semantic/signatures.ts`
- Apex branches of `packages/core/src/semantic/resolution.ts`
- Apex branches of `packages/core/src/semantic/hovers.ts`
- Apex branches of `packages/core/src/semantic/references.ts`

Removal must be a separate change from default promotion. Each deletion needs a
search-based proof that no production, fallback, differential, accuracy or
test consumer remains, followed by the full behavior suite.

## Must remain

The following are host responsibilities or intentional integration boundaries:

- LSP lifecycle, handlers, routing, cancellation and result conversion;
- workspace discovery, file access, scheduling and open-document ownership;
- native/WASM loading, fallback selection, status reporting and disposal;
- `LwcIndex`, template completion/hover and LWC cross-language use indexing;
- named metadata, labels, links and schema-index ownership;
- `workspace/typings.ts`, declaration rendering, source maps and publication;
- Salesforce metadata fetching, validation and snapshot provenance;
- the TypeScript plugin and its in-memory TS7 declaration machinery;
- `SemanticWorkspace` portions that own the host model or non-Apex indexes;
- differential harnesses and reference tests while parity is being accepted.

`ApexFactsBackend` and TypeScript document/syntax storage remain until Rust
fully replaces their open-edit and recovery contracts and the TypeScript
fallback is intentionally retired. They are not removable merely because Rust
answers a query.

## Required removal gates

Before an M6 deletion batch:

1. Default promotion has been separately approved and has rollback evidence.
2. Native and WASM cover every supported host, with TypeScript fallback behavior
   tested and observable.
3. The 306 TypeScript-only cases have either a concrete Rust implementation and
   regression test or an explicit accepted unsupported classification.
4. Generated typings, LWC links, TS7 behavior, metadata and routing have no
   remaining Apex implementation dependency.
5. The deletion diff is independently reviewed and the complete verification
   matrix passes.

## Current deletion decision

No listed Apex implementation has passed the removal gates. `ApexIndex` remains
an input to generated typings and the TypeScript reference workspace;
`FileResolver`, `soqlAt`, position syntax, completion, signatures, resolution,
hover and references remain reachable through that reference/fallback path and
its tests; and the Apex document store still supplies open-edit and recovery
contracts. Therefore this checkpoint removes no legacy semantic module.
