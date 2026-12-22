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

## Retirement batch: Rust failure isolation

The first retirement batch is complete. When a Rust semantic workspace exists,
an Apex update failure now records the Rust failure, leaves Apex unanswered and
does not update the TypeScript Apex index. Disk rescans still recreate Rust;
non-Apex host indexes continue to update. The Rust integration regression test
proves that a failed Rust update no longer returns a TypeScript definition.

This batch removed **0 legacy implementation LOC** and added no replacement
parser. It removed the runtime recovery path while preserving the historical
reference implementation and its differential tests.

## Current deletion blocker

The next deletion cannot safely be a file removal. `SemanticWorkspace` is the
host seam used by LWC, metadata, named indexes, declaration rendering and
source maps, but it also owns `ApexIndex` and exposes the TypeScript reference
semantic methods. `workspace/typings.ts` still uses the Apex index when the
reference workspace is deliberately exercised, and the differential/reference
tests instantiate the same class. Deleting `ApexIndex` or `FileResolver` in
place would therefore remove the required reproducible TypeScript baseline and
break host responsibilities.

The mandatory next batch is to split the host workspace seam from the
historical reference workspace (or move the reference into a separate package),
then rerun the differential fixtures. Only after that seam exists can the
legacy parser, index and resolver modules be deleted with an accurate LOC
count.
