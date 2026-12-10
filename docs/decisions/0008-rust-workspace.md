# 8. A maintained Rust workspace beside TypeScript core

Status: **accepted** (2026-12-10): the workspace, bindings and conformance contract, and Apex facts as the
first subsystem. Builds on [decision 7](0007-rust-core-option.md).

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
- **TypeScript core is the reference for well-formed code.** Rust code answers nothing in editors until it
  matches core:
  - on recorded conformance inputs (`packages/native/conformance/apex`), in `cargo test`;
  - through both bindings, on generated text and, locally, the corpora of `scripts/core-baseline.mjs`.

  On damaged code the two recover differently, and core is not assumed right: differences are scored against
  the undamaged file (see the facts evidence below).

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

## The first subsystem: Apex facts

**Apex facts for workspace indexing**: what `extractApexFacts` reads, from a syntax tree.
- **Why it comes first.**
  - It is the coarse operation decision 7 measured.
  - Its inputs and outputs are pure data.
  - The baseline compares its answers record by record.
- **The syntax tree of experiments C and D is part of it** (`crates/tatzeroko-core/src/syntax`):
  - a lossless lexer: every byte belongs to exactly one token, trivia included;
  - an event parser with error recovery and a nesting limit;
  - a compact tree of parallel arrays with explicit syntax kinds;
  - block-local incremental reparsing.

  `facts::extract` reads the tree. It returns names as written and offsets in UTF-16 code units. TypeScript
  keeps interning into the symbol pool and the `@AuraEnabled` exposure step.
- **Checks.**
  - `cargo test`:
    - the facts core recorded for each conformance input;
    - recovery cases;
    - properties: names lie at their offsets, results are deterministic, the tree rebuilds its text, and
      incremental reparsing equals a full parse;
    - 20,000 levels of nesting.
  - Both bindings against core on the conformance inputs and, locally, every corpus file; against each other
    on damaged text.
  - `.github/workflows/fuzz.yml` fuzzes the lexers, facts and reparsing nightly.
- **Before it answers in editors:**
  - a Rust-owned workspace with batched calls;
  - interning that keeps the symbol pool's ids;
  - per-platform addons in the VSIX, with the WebAssembly fallback;
  - an explicit setting, with TypeScript the default until the measurements hold;
  - unexpected native failures reported, never masked by a silent fallback.

### Facts evidence

Apple M5 Pro, Node 24; the 1,497 Apex files and 18.5 M UTF-16 units of the five corpora.

- **Well-formed files.** All 1,497 give the same facts as core, through both bindings.
- **Damaged files.** 5,975 truncations and insertions, scored against the facts of the undamaged file:

  | | Real declarations lost | Declarations invented | Files where it does worse |
  |---|---|---|---|
  | core | 20,700 of 98,770 | 2,323 | 1,371 |
  | Rust | 8,829 | 1,874 | 118 |

  - Core's remaining advantages are mostly fields invented from locals, such as `ex` in a `catch`.
  - Rust's are recovery trade-offs: an unterminated quote, an inserted brace, comment prose read as fields.
  - Core also gives `end: 0` for a type in a truncated file; Rust ends it at its last token.
- **Speed** (criterion in Rust; medians of 9 passes through Node):

  | Work, whole corpus | Time |
  |---|---|
  | Rust: core-compatible tokens / lossless lexing | 28 ms / 17 ms |
  | Rust: lexing and parsing | 46 ms |
  | Rust: facts, from text | 74 ms |
  | Core: `extractApexFacts`, interning included | 119 ms |
  | Addon: `extractFacts`, one file per call, objects | 100 ms |
  | WebAssembly: `extractFacts`, one file per call, JSON | 138 ms |

  - The addon spends about 26 ms building objects. Hence the batched, Rust-owned design: per-file calls are
    for conformance.
  - Within Rust's 74 ms, the identifier set takes 22 ms.
- **Memory.** A retained document (text, tree and UTF-16 map) is 3.1× its source: 58 MB for the corpora, 2.6 M
  tokens and 1.3 M nodes.
- **Sizes.** The addon is 0.66 MB on darwin-arm64; the WebAssembly module is 155 kB (51 kB gzip), against 26 kB
  for the lexer alone.

## Packaging, still open

- Per-platform addons:
  - the targets are darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64 and win32-arm64;
  - musl and Alpine need their own builds;
  - sizes: the lexer's addon is 0.53 MB on darwin-arm64 (0.42 MB stripped), and experiment D's engine was
    0.73 MB.
- CI builds and checks the bindings on Linux, macOS and Windows runners, not yet in a VSIX.
