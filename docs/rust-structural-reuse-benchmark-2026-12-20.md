# Structural declaration reuse checkpoint: 2026-12-20

This checkpoint uses five fresh processes per cell on macOS `darwin-arm64`
with the corrected UTF-16 LSP range-edit harness. It covers four Apex corpora
and TypeScript, native Rust, and WASM Rust. Rust cells use the real Apex
document store and semantic workspace.

| Corpus | TypeScript edit | Native edit | WASM edit | Native lowering | Native peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| NPSP | 1.21 ms | 17.21 ms | 31.25 ms | 1.40 ms | 451.5 |
| NebulaLogger | 6.63 ms | 22.78 ms | 36.79 ms | 9.76 ms | 191.2 |
| fflib-apex-common | 0.57 ms | 1.86 ms | 3.98 ms | 0.62 ms | 97.5 |
| apex-recipes | 0.31 ms | 1.54 ms | 3.49 ms | 0.39 ms | 100.8 |

Sustained native medians were NPSP `0.0655 ms`, NebulaLogger `0.0428 ms`,
fflib `0.2317 ms`, and apex-recipes `0.0957 ms`. WASM phase clocks remain zero
by design; wall-clock edit measurements remain valid.

## Accepted structural reuse

The syntax-delta path now handles a narrow declaration-only case:

- declaration items are lowered from the updated parse;
- existing method/constructor body keys must remain exactly equal;
- parameter lists must remain unchanged;
- every body must remain a complete block with the same UTF-16 extent modulo
  the measured source shift;
- the old `Arc<BodyHir>` is retained and only position tables are shifted;
- changed declarations still run through normal semantic invalidation.

Return-type edits reuse bodies without lowering them. Parameter changes,
overload insertion/removal, changed body ownership, malformed edits, and
ambiguous structural changes fall back to ordinary lowering. Syntactic reuse
does not decide dependency invalidation.

NebulaLogger semantic lowering fell from the prior approximately `19.86 ms`
to a `9.76 ms` median in this matrix. The end-to-end native edit median fell
from the prior approximately `32.7 ms` smoke result to `22.78 ms`.

## Lowering traversal optimization

Method and constructor body discovery previously called `declaration_body`
once per fact member; each call scanned the syntax tree. Body discovery now
builds one UTF-16 member-offset-to-block map and performs O(1) lookups during
body lowering. This changes only temporary traversal structure and preserves
the stored HIR and positions.

## Dependency-postings rejection

The separate conservative-postings experiment remains rejected. It reduced
NPSP first-edit preparation but made NebulaLogger refresh 616 candidate bodies,
raising its first edit to roughly `397 ms`. Lexical postings are useful as a
candidate index, not as the final refresh set; no graph change is included in
this structural batch.

## Verification

- 177 Rust unit tests plus all Rust workspace tests
- Rust Clippy
- 208 language-server tests
- TypeScript and Biome checks
- Native/WASM build and the canonical 60-cell benchmark matrix
