# Agent instructions

Tatzeroko gives Salesforce projects semantic code intelligence: navigation,
references, hovers, completion and typed declarations across Apex, Lightning web
components and metadata. How the packages fit together is in
[docs/architecture.md](docs/architecture.md); why, in
[docs/decisions/](docs/decisions/README.md).

## Packages

| Package | Role |
|---|---|
| `packages/core` | Everything Salesforce-specific; no editor or LSP code. Bundled into the server. |
| `packages/language-server` | LSP server over core; also answers the extension's TypeScript 7 requests. |
| `packages/typescript-plugin` | tsserver plugin serving declarations from memory. |
| `packages/native` | One TypeScript API over the Rust crates' Node-API and WebAssembly builds ([decision 8](docs/decisions/0008-rust-workspace.md)). |
| `packages/tatzeroko-vscode` | The VS Code extension. |
| `crates/tatzeroko-core` | Pure Rust computation over text: syntax tree, Apex facts, batches, open documents. |
| `crates/tatzeroko-node`, `crates/tatzeroko-wasm` | Node-API (napi-rs) and WebAssembly (wasm-bindgen) bindings; they only convert values. |

## Commands

```sh
pnpm install
pnpm build                      # every package
pnpm test                       # unit tests, without the extension
pnpm typecheck
pnpm lint                       # Biome lint and format; pnpm lint:fix applies fixes
pnpm -C packages/<name> test    # one package
cargo test --workspace          # Rust crates; fmt and clippy as in ci.yml
pnpm -C packages/native build:rust && pnpm -C packages/native test:conformance
TATZEROKO_CORPORA=.corpora pnpm -C packages/native test:corpora  # every corpus file
node packages/native/scripts/lifecycle-stress.mjs  # addon start and teardown, as in ci.yml
```

Run tools through `pnpm exec <tool>` or a package script, never `npx` or
`pnpm dlx`: those fetch whatever the registry has under that name when it
is not installed (`npx biome` is not Biome). `.npmrc` sets `yes=false` so
that npx refuses instead.

Extension integration suites run only through
`packages/tatzeroko-vscode/scripts/vscode-test.mjs` (`default`, `rust-native`,
`rust-wasm`, `rust-fallback` (only with `--vsix` of a universal VSIX), `native`, `coexistence`, `salesforce-native`, `salesforce-disabled`), which isolates VS
Code in a throw-away profile. `salesforce-coverage` is a measurement, run only
by name: which Apex completions and signatures Salesforce's pinned server
offers. Rerun it when the Salesforce pin moves; `auto` routing depends on it. Manual checks
follow [docs/manual-testing.md](docs/manual-testing.md).

`scripts/core-baseline.mjs` records what core answers on pinned public
projects (`record`), compares two recordings record by record (`compare`) and
times each phase (`time`). Use it for any core change meant to preserve
behaviour: `pnpm baseline:compare` records `main` and the working tree and
compares them ([docs/benchmarking.md](docs/benchmarking.md)).
`scripts/accuracy.mjs` measures accuracy,
not speed. There are no other benchmarks; measure with reproducible commands
on public projects.

## Project constraints

These apply to every change and take precedence over general guidance.

- **Never guess.** Where the files do not decide an answer, give none rather
  than a likely one. Misleading navigation or types are worse than missing
  ones.
- **Never write to the user's workspace.** Declarations and other generated
  content live in memory
  ([decision 2](docs/decisions/0002-no-workspace-writes.md)).
- **Coexist with Salesforce's extensions.** Routing decides where Tatzeroko
  answers beside them; do not duplicate or suppress their answers without
  reason.
- **Keep editors responsive.** Bound work, defer what can wait, and fall back
  to the editor's own answer rather than block it.
- **Respect project and package boundaries.** Answers cross into another
  project only along a declared package dependency or when the user enables
  it.
- **Rust-first computation, one subsystem at a time**
  ([decision 9](docs/decisions/0009-rust-first-engine.md)). Computation
  moves to the Rust engine in coherent subsystems; while one migrates, its
  new behaviour lands in Rust. TypeScript keeps host integration: do not
  rewrite it for Rust's sake. No native build becomes the default before its
  subsystem passes the decision's reliability gates.
- **Never touch the developer's own editor.** Editor tests use the isolated
  infrastructure above, never a personal VS Code profile or extensions.

## Engineering standards

Use the `engineering-standards` skill
(`.agents/skills/engineering-standards/`) when writing, refactoring or reviewing
code. `packages/language-server` is the reference implementation of its
patterns: start with `src/index.ts`, `src/context.ts`, `src/handlers.ts`,
`src/workspace/index.ts` and `src/native-overlay/index.ts`.

It still contains known debt. Do not copy these as approved patterns:

- regular-expression parsing of generated declarations
  (`workspace/queries.ts`).

`packages/core` is the reference for algorithmic code. Its indexes and symbol
pool are classes, and its lexer is a function over typed arrays; their compact
representations (typed arrays, interned strings, incremental per-file updates)
are intentional, so keep them. `src/semantic/` shows a class that keeps its
public contract while its questions live in modules of functions that read
the indexes and keep no state.

`crates/tatzeroko-core` is the reference for Rust: `syntax/tree.rs` for
compact parallel arrays, `documents.rs` for a persistent store with refusals
and an error enum, `batch.rs` for a boundary encoding.
`crates/tatzeroko-node/src/lib.rs` is the reference for bindings, including
`FactsExtractor`, which joins its own threads on `dispose` and `Drop`.

Build facts that affect refactoring in core:

- Core compiles with `tsc` to CommonJS and is bundled into the server by
  esbuild, so a function or constant imported from another module is a
  property read at run time. Measure before moving a helper or constant a hot
  loop uses into another module; sharing the lexer's punctuation constants
  was measured 0.4–3.2% slower in resolution and reverted.
- `tsc` does not delete outputs of moved or deleted modules, and
  `require("./x")` prefers a stale `x.js` to `x/index.js`. Remove
  `packages/core/dist` after moving modules.
- Core is private. `src/index.ts` exports only what the language server, the
  TypeScript plugin's tests and `scripts/` use.

A new language-server feature usually needs its capability declared in `src/lifecycle.ts`, a `decorate*` handler beside its siblings, and consideration of routing in src/routing.ts. Preserve independent provider behavior and verify coexistence with Salesforce's extensions.

## Git

- Do not commit, push, merge, tag, publish or trigger remote CI unless asked.
- Commit messages follow Conventional Commits (commitlint).
- Do not add AI co-author trailers, promotional footers or agent session links
  to commits or pull requests.
- Do not rewrite history without explicit permission.
