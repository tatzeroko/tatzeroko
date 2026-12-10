# 8. A maintained Rust workspace beside TypeScript core

Status: **accepted** for the workspace, bindings and conformance contract (2026-12-10). The first subsystem to
answer in editors is **proposed** below and needs its own approval. Builds on [decision 7](0007-rust-core-option.md).

## Decision

- One Cargo workspace at the repository root, pinned by `rust-toolchain.toml`. Every crate is private: version
  `0.0.0`, `publish = false`.
  - `crates/tatzeroko-core` is pure computation over text. It depends on no Node.js, WebAssembly, editor or
    Salesforce code.
  - `crates/tatzeroko-node` is the Node-API binding, built with napi-rs 3.
  - `crates/tatzeroko-wasm` is the WebAssembly binding, built with wasm-bindgen.
  - Both bindings only convert values.
- `packages/native` is one TypeScript API over both builds (`loadBackend`, `loadPreferredBackend`). It prefers the
  addon and falls back to WebAssembly. When neither was built it returns nothing, and callers keep TypeScript.
- Offsets are UTF-16 code units, as JavaScript counts them, on both sides of the boundary.
- **TypeScript core is the reference.** Rust code answers nothing in editors until it matches core:
  - on recorded conformance inputs (`packages/native/conformance`), in `cargo test`;
  - through both bindings, on generated text and, locally, the corpora of `scripts/core-baseline.mjs`.

## Evidence

The lexer is the first port: `tokenize` of `packages/core/src/apex/lexer.ts`. Measured on an Apple M5 Pro,
Node 24, over 1,497 Apex files and 18.5 M UTF-16 units of the five corpora; medians of 7 passes.

| Build | Load | Whole corpus | Largest file (682 k units) | Same tokens as core |
|---|---|---|---|---|
| TypeScript core | — | 33 ms | 1.15 ms | reference |
| Node-API addon | 0.7 ms | 19 ms | 0.50 ms | 1,515 files, all |
| wasm-bindgen | 0.8 ms | 100 ms | 2.10 ms | 1,515 files, all |
| napi-rs WebAssembly (`wasm32-wasip1-threads`) | 24 ms | 294 ms | 10 ms | 1,514 files, all |

- **napi-rs's WebAssembly target is rejected for now.**
  - It is about 3× slower than wasm-bindgen and 24 ms slower to load.
  - It needs Node's experimental WASI, emnapi at a matching beta version and a 172 kB module.
  - wasm-bindgen's module is 26 kB (10 kB gzip).
- **WebAssembly is slower than TypeScript for lexing alone**, because the text crosses the boundary as UTF-8 and
  the arrays are copied back. Ports belong behind coarse operations that keep their data in Rust; a per-call
  lexer is not one.
- **Electron.** Both builds load and match core:
  - in VS Code 1.100 (Electron 34, Node 20.19, Node-API 9);
  - in VS Code 1.150 (Electron 43, Node 24.22, Node-API 10).

  On macOS, VS Code's hardened runtime refuses an unsigned addon in `Code` and `Code Helper`, but not in
  `Code Helper (Plugin)`, which has `disable-library-validation`. Inside the extension host a default `fork`
  runs that helper, and a forked child loaded the addon. So the language server can load it without signing.
- **A defect the contract caught.** napi-rs keeps Node-API's NUL terminator in the UTF-16 buffer, so a comment
  running to the end of a file ended one unit late. The corpora missed it; a recorded edge case did not.

## Proposed: the first subsystem

**Apex facts for workspace indexing**: `tokenize` plus `extractApexFacts`, as one call per batch of files.
- **Why it comes first.**
  - It is the coarse operation decision 7 measured: 39–51 ms against 91–105 ms for NPSP, before Rayon.
  - Its inputs and outputs are already pure data.
  - The baseline compares its answers record by record.
- **Prerequisites before it answers in editors:**
  - a facts port with conformance on the corpora;
  - interning that keeps the symbol pool's ids;
  - per-platform addons in the VSIX, with the WebAssembly fallback;
  - a setting that keeps TypeScript as the default until the measurements hold.
- **Not yet:** incremental parsing and the syntax tree of experiments C and D. They keep their
  differential tests and follow once facts conform, since a tree no TypeScript code reads cannot be checked
  against core.

## Packaging, still open

- Per-platform addons:
  - the targets are darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64 and win32-arm64;
  - musl and Alpine need their own builds;
  - sizes: the lexer's addon is 0.53 MB on darwin-arm64 (0.42 MB stripped), and experiment D's engine was
    0.73 MB.
- CI builds and checks the bindings on Linux, macOS and Windows runners, not yet in a VSIX.
