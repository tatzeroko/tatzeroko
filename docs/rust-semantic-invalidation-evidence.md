# Rust semantic invalidation evidence

Recorded on 2026-12-17 from:

```sh
node scripts/rust-semantic-invalidation-benchmark.mjs native
node scripts/rust-semantic-invalidation-benchmark.mjs wasm
```

The workload contains four source files:

- `/provider/core/Shared.cls`
- `/provider/core/Other.cls`
- `/consumer/app/Client.cls`
- `/consumer/app/Unrelated.cls`

`Client` references `Shared` and a metadata-backed `Account.Name` field;
`Unrelated` references `Other`. The benchmark also adds and removes
`/provider/core/NewType.cls`.

## Measurements

| Operation | Native latency | WASM latency | Native recomputation | WASM recomputation | Affected files |
|---|---:|---:|---:|---:|---|
| Shared declaration edit (median of 20) | 0.016792 ms | 0.072833 ms | 2 bodies | 2 bodies | `Shared.cls`, `Client.cls` |
| Add `NewType.cls` | 0.011541 ms | 0.114874 ms | 0 bodies | 0 bodies | none |
| Remove `NewType.cls` | 0.008709 ms | 0.117749 ms | 1 body | 1 body | `NewType.cls` |
| `Account.Name` metadata edit | 0.013667 ms | 0.058375 ms | 1 body | 1 body | `Client.cls` |

The shared declaration edit alternated between a no-op-equivalent update and a
signature change; the reported scope set was `[0, 2]`, so the table reports the
semantic-change case. The add/remove sequence reports the removed file's own
body as recomputation work.

## Retained dependency graph

Both backends retained:

- 4 indexed bodies
- 10 forward dependency edges
- 10 reverse dependency memberships

Estimated dependency-only retained memory was **3,793 bytes native** and
**2,229 bytes WASM**. The complete Rust-owned workspace estimate was **23,974
bytes native** and **15,142 bytes WASM**.

These are logical capacity estimates, excluding allocator metadata, hash-table
control bytes and process RSS.

## Latest semantic-milestone rerun

After the nested-type, platform-return, metadata-type and qualified-cast
changes, the same workload was rerun:

| Operation | Native latency | WASM latency | Native recomputation | WASM recomputation |
|---|---:|---:|---:|---:|
| Shared declaration edit (median of 20) | 0.019542 ms | 0.068667 ms | 2 bodies | 2 bodies |
| Add `NewType.cls` | 0.011167 ms | 0.022917 ms | 0 bodies | 0 bodies |
| Remove `NewType.cls` | 0.008125 ms | 0.061708 ms | 1 body | 1 body |
| `Account.Name` metadata edit | 0.011834 ms | 0.028375 ms | 1 body | 1 body |

The graph remained at 4 bodies, 10 forward edges, 10 reverse memberships,
3,793 native dependency bytes and 2,229 WASM dependency bytes. This rerun is
not a controlled performance comparison; it confirms scope and retained-memory
stability while semantic coverage expanded.

## Interpretation

This is evidence of correctness and measured cost for the representative
workload. It is **not evidence of a performance improvement**: no equivalent
pre-typed-dependency baseline was recorded in this run. The invalidation
benefit is established by scope (the unrelated body is not recomputed), while
latency and memory should be compared with a future lexical-invalidation
baseline before claiming a speed or memory win.
