# Historical performance optimization audit

This audit compares the TypeScript optimization batches shipped around v0.3.1
and v0.3.2 with the current Rust semantic workspace. It is a classification,
not a claim that a Rust counterpart is equally fast.

## Release batches

The v0.3.1 tag is `551f690`; v0.3.2 is `0409576`. The relevant post-v0.3.2
optimization batch runs from `8d79822` through `f815cab`.

| Commit | TypeScript optimization | Rust status |
|---|---|---|
| `b3b52d5` | Cache project/unit ownership and bounded SObject views | **Missing; measure**. Rust ownership scans layout vectors and has no SObject-view cache. |
| `2b4f710` | Index named metadata by kind and name | **Deferred**. Named metadata is outside the current Apex-first Rust scope. |
| `8ae9ede` | Avoid per-file `realpath` in the TS7 overlay | **Obsolete for Rust**. Rust does not resolve virtual TS overlay paths. |
| `7755199` | Release replaced TS7 snapshots | **Obsolete for Rust**. Rust owns a persistent semantic workspace, with explicit disposal. |
| `8d79822` | Reuse one resolver's tokens across label/SOQL/hover paths | **Partial; measure**. Rust retains parsed semantic representations, but no equivalent label workload exists. |
| `f9e302c` | Read nearby label tokens and lex a request file once | **Partial; measure**. Rust position queries use retained syntax/positions; parity is not proven for all requests. |
| `da2a473` | Bounded exact-text token cache for open documents | **Partial; measure**. Rust's document store retains parsed documents, but semantic updates still lower source separately. |
| `4fb7b6e` / `03e826c` | Avoid repeated local-scan lowercasing | **Obsolete as a direct port**. Rust uses interned normalized names. |
| `495f925` | Parse only the cursor's surrounding member | **Partial; measure**. Rust lowers full files to maintain its semantic index. |
| `f815cab` | Avoid V8 frozen-array loop slowdown for triggers | **Obsolete for Rust**. Rust collections do not have the V8 hidden-class issue. |

The directly reusable historical principle is **avoid work whose observable
answers cannot change**. The first Rust optimization below applies that
principle to dependency graph maintenance.

## Reused existing research

Already implemented Rust techniques include compact syntax arrays,
incremental parsing, body-local and workspace name interning, stable body IDs,
preorder lowering stacks, deferred dependency construction, retained-capacity
accounting and no retained query-result cache. Earlier experiments found that
arenas/small-vector alternatives did not win for the syntax representation.

The open backlog remains valid. SIMD, Rayon, new arenas and storage rewrites
remain deferred until unnecessary semantic work is eliminated.
