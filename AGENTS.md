# Agent instructions

Tatzeroko gives Salesforce projects semantic code intelligence: navigation,
references, hovers, completion and typed declarations across Apex, Lightning web
components and metadata. How the packages fit together is in
[docs/architecture.md](docs/architecture.md); why, in
[docs/decisions/](docs/decisions/README.md).

## Packages

| Package | Role |
|---|---|
| `packages/core` | Projects, metadata, LWC, typings, and `HostWorkspace`, which asks the Apex engine; no editor or LSP code. Bundled into the server. |
| `packages/language-server` | LSP server over core; also answers the extension's TypeScript 7 requests. |
| `packages/typescript-plugin` | tsserver plugin serving declarations from memory. |
| `packages/native` | One TypeScript API over the Rust crates' Node-API and WebAssembly builds ([decision 8](docs/decisions/0008-rust-workspace.md)). |
| `packages/tatzeroko-vscode` | The VS Code extension. |
| `crates/tatzeroko-core` | The Apex engine, the only one: syntax, facts, open documents, workspace index and resolver. |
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
pnpm -C packages/native build:rust --fault-injection && pnpm -C packages/native test:faults  # panics; also in language-server
TATZEROKO_CORPORA=.corpora pnpm -C packages/native test:corpora  # both builds agree on every corpus file
node packages/native/scripts/lifecycle-stress.mjs  # addon start and teardown, as in ci.yml
```

Run tools through `pnpm exec <tool>` or a package script, never `npx` or
`pnpm dlx`: those fetch whatever the registry has under that name when it
is not installed (`npx biome` is not Biome). `.npmrc` sets `yes=false` so
that npx refuses instead.

Extension integration suites run only through
`packages/tatzeroko-vscode/scripts/vscode-test.mjs` (`default`, `rust-native`,
`rust-wasm`, `rust-fallback` (only with `--vsix` of a universal VSIX), `native`, `coexistence`, `salesforce-native`, `salesforce-disabled`, `salesforce-language-server`), which isolates VS
Code in a throw-away profile. `native` and the `salesforce-*` suites install
pinned extension versions; `TZ_EXTENSIONS=latest` installs current ones, in
separate `verify.yml` entries for `native` and `salesforce-native`. `salesforce-coverage` is a measurement, run only
by name: which Apex completions, signatures and navigation Salesforce's pinned
server offers; `salesforce-coverage-symbols` runs it with Salesforce's document
symbols enabled. Rerun both when the Salesforce pin moves; `auto` routing of Apex
completion and signature help depends on the completion and signature records. `provider-merge`, also run only by name, measures how VS Code combines
two providers of one navigation feature. Manual checks
follow [docs/manual-testing.md](docs/manual-testing.md).

`scripts/core-baseline.mjs` records what core and the engine answer on pinned public
projects (`record`), compares two recordings record by record (`compare`) and
times each phase (`time`). Use it for any change to core or a crate meant
to preserve behaviour: `pnpm baseline:compare` records `main` and the working tree and
compares them ([docs/benchmarking.md](docs/benchmarking.md)).
`scripts/accuracy.mjs` measures accuracy; its floors may only be tightened.
`pnpm benchmark` measures the server's latency and memory against its budgets.
`scripts/navigation-measure.mjs` measures the engine questions navigation
builds on, on public, synthetic and (with `--private`, aggregates only)
private projects. `scripts/reference-benchmark.mjs` times Find All References
on the names with the most to read, and compares answers between two builds
([docs/benchmarking.md](docs/benchmarking.md)). There are no other benchmarks;
measure with reproducible commands on public projects.

Tests of core, the language server and the plugin load the engine built in
`packages/native/artifacts`: run `build:rust` after changing a crate.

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
  ([decision 9](docs/decisions/0009-rust-first-engine.md)). All Apex
  computation is in Rust, with no TypeScript implementation behind it: new
  Apex behaviour lands there, and an engine that fails says so. Other
  computation moves in coherent subsystems, and none becomes the default
  before it passes the decision's reliability gates. TypeScript keeps host
  integration: do not rewrite it for Rust's sake.
- **Never touch the developer's own editor.** Editor tests use the isolated
  infrastructure above, never a personal VS Code profile or extensions.

## Engineering standards

Use the `engineering-standards` skill
(`.agents/skills/engineering-standards/`) when writing, refactoring or reviewing
code. `packages/language-server` is the reference implementation of its
patterns: start with `src/index.ts`, `src/context.ts`, `src/handlers.ts`,
`src/workspace/index.ts` and `src/native-overlay/index.ts`.

`packages/core/src/semantic/` shows a class that keeps its public contract
while its questions live in modules of functions that read the indexes and
keep no state.

`crates/tatzeroko-core` is the reference for Rust and for algorithmic code:
`syntax/tree.rs` for compact parallel arrays, `documents.rs` for a persistent
store with refusals and an error enum, `semantic_db/resolver.rs` for resolving
at the question instead of caching, `semantic_db/wire.rs` for a boundary.
`crates/tatzeroko-node/src/lib.rs` is the reference for bindings, including
the runtime, which joins its own threads on `dispose` and `Drop`.

Build facts that affect refactoring in core:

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
