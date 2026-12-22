# Internal Rust promotion checkpoint

Status: **internal migration branch only**. This checkpoint does not claim
public production readiness and does not authorize merge, package publication
or extension release.

## Recoverability

The verified dual-engine architecture is recoverable at the pushed tag
`rust-dual-engine-c15a5e9`. It contains the Rust semantic backend, the
TypeScript fallback/reference implementation, packaged platform evidence,
parser fuzz evidence and the pre-promotion reliability assessment.

The current internal-promotion branch head is `0ad055c` plus documentation
updates. Public release acceptance remains blocked by the native/WASM
performance failures recorded in
`docs/rust-production-readiness-2026-12-20.md`.

## Internal routing decision

An attempted default-setting change was verified against the existing default
VS Code suite and stopped: 9 of 21 tests failed, including SOQL completion,
Apex completion, virtual typings, schema sync, cross-project references and
status reporting. Promoting the default would lose mandatory functionality.

Therefore the branch retains the existing explicit Rust selection seam:

1. native is preferred when the Rust backend is explicitly selected;
2. the Rust loader visibly falls back to WASM when native cannot load;
3. a failed Rust workspace is reported and the host can rescan through the
   TypeScript fallback;
4. TypeScript remains the production default and reference backend.

No default-routing change is retained in this checkpoint.

## Ownership retained

TypeScript continues to own LSP lifecycle, routing, cancellation, workspace
discovery, file access, scheduling, native/WASM loading and fallback, LWC and
template behavior, named metadata, links, schema indexes, declaration
rendering, source maps, TS7 publication and Salesforce integration.

The TypeScript semantic implementation remains available for fallback,
differential comparison, accuracy scripts and reference tests. Rust promotion
does not make those consumers disappear.

## Parity gaps that block deletion

The current differential and parity records retain these gaps:

- 194 nested-type, enum or static-syntax TypeScript-only cases;
- 102 platform or metadata cases;
- 10 receiver, inference or scope cases;
- intentionally unsupported platform declaration locations and signatures;
- broader damaged-operation and metadata/SOQL parity beyond the accepted
  fixtures.

No mandatory host functionality is removed. No Apex semantic implementation is
deleted in this checkpoint because `ApexIndex`, `FileResolver`, SOQL and
position helpers, and the TypeScript semantic operations remain reachable from
the fallback/reference workspace, typings fallback, accuracy tooling and
parity tests.

## Consolidation decision

The safe consolidation in this batch is limited to the consumer-proof
inventory and the recoverable dual-engine checkpoint. Legacy TypeScript
computation and storage remain because the attempted default promotion lost
supported behavior and because the fallback/reference baseline is still
required. Optimization is a separate phase and must not begin from this
checkpoint.
