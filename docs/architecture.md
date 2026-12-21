# Architecture

This describes the source branch. For the released extension, see the
[product documentation](https://tatzeroko.dev/docs/). Design decisions are in
[`decisions/`](decisions/README.md).

## Packages

| package | published | role |
|---|---|---|
| `packages/core` (`@tatzeroko/core`) | no, private, 0.0.0 | Everything Salesforce-specific: project discovery from `sfdx-project.json`, the Apex extractor and resolver, SOQL, metadata, LWC, typings. No editor or LSP code. Bundled into the language server by esbuild. |
| `packages/language-server` (`@tatzeroko/language-server`) | npm | An LSP server over core: definitions, references, hover, completion, file watching, routing beside Salesforce's servers, the status request, typings for the plugin, answers for TypeScript 7. Builds the server (`dist/index.js`) and the separate org sync process (`dist/org-sync.js`). |
| `packages/typescript-plugin` (`@tatzeroko/typescript-plugin`) | npm | A tsserver plugin that serves the typed declarations (`@salesforce/apex/…`, labels, schema, …) from memory. |
| `packages/native` (`@tatzeroko/native`) | no, private, 0.0.0 | One API over the Rust crates' Node-API addon and WebAssembly module ([decision 8](decisions/0008-rust-workspace.md)). Bundled into the language server like core; the builds themselves are loaded from a folder the extension names. |
| `packages/tatzeroko-vscode` | Marketplace | The extension: starts the server, hands typings to the plugin, adds the status command and the TypeScript 7 middleware. |

The extension's VSIX carries the server and the plugin from the workspace, not
from npm (`scripts/package-vsix.mjs`), so the extension and the npm packages of
one release hold the same code.

## Flow

```
VS Code ── LSP ──► language server (core) ── reads ──► workspace files (never writes)
   │                     │
   │  tatzeroko/typings  │  (notification: declarations per project)
   ◄─────────────────────┘
   │
   ├─ TypeScript 5.9 / 6.x: configurePlugin ──► tsserver + @tatzeroko/typescript-plugin
   │                                              (declarations in memory; tells VS Code
   │                                               to re-check open files when they change)
   │
   └─ TypeScript 7 native preview (loads no plugins): registerLspMiddleware
        definition, hover, diagnostics, module-name completion
        ── tatzeroko/script ──► language server answers for known modules
```

- **Nothing is written to the workspace** ([decision 2](decisions/0002-no-workspace-writes.md)):
  declarations live in the plugin's memory; nothing goes in `.sfdx` or
  `node_modules`.
- **Projects:** every `sfdx-project.json` is a project with its own namespace and
  package directories. Answers stay inside a project, except along a
  package's declared `dependencies` (on by default) and, with
  `tatzeroko.experimental.crossProjectApex`, into any project. What each
  index lets a file see is in [visibility.md](visibility.md).
- **Workspace folders and files on disk:** every workspace folder is indexed,
  including folders added later, and a removed folder's files and projects
  are forgotten; only the folder that changed is scanned. The index follows
  the editor's file watcher. A folder created, moved or deleted arrives as
  one event for all it holds, so the server walks or forgets just that
  folder. One holding an `sfdx-project.json` rescans everything, as the
  projects may have changed.
- **Never guess** ([decision 4](decisions/0004-resolution-and-references.md)):
  where the files do not decide an answer (standard objects without metadata,
  `TYPEOF`, dynamic SOQL, a class name declared by two dependencies), there is
  none rather than a likely one.

## Rust builds (internal migration default)

The accepted direction,
a Rust-first engine that becomes the default subsystem by subsystem once
reliability gates pass, is [decision 9](decisions/0009-rust-first-engine.md).

`tatzeroko.experimental.apexFactsBackend` chooses which build extracts Apex
facts while the workspace is indexed: the native addon (the default), the
WebAssembly build, or TypeScript as the explicit reference/recovery backend.

- The server reads files in batches of 32. With a Rust build, each batch's
  Apex files go to it in one call. It extracts them in parallel and returns
  one encoding: a string table and an array of numbers
  (`crates/tatzeroko-core/src/batch.rs`).
- Core decodes that into the same objects, interned strings and symbol ids
  that `extractApexFacts` gives (`decodeApexFacts`). The index and every
  question after it are unchanged.
- With a Rust build, open Apex editors are kept parsed in it
  (`crates/tatzeroko-core/src/documents.rs`). The server's `TextDocuments`
  reads each change into UTF-16 offsets with its own `offsetAt`
  (`document-edits.ts`), so that the store reads every position as the
  server does. The store re-parses one block when it can, and its facts are
  indexed as the document's (`workspace/open-documents.ts`). It also says
  whether generated declarations changed, so that an edit inside a body
  does not republish them. For completion and signature help, the server
  also requests syntax at the cursor from the store for the open document
  version. TypeScript still tokenizes the text for the resolver. Without a Rust build, open editors go through TypeScript.
- Requested `native`, the server loads the native addon, or where it is
  missing, refused by the platform or fails to start, the WebAssembly build,
  then TypeScript (`apex-facts-backend.ts`). Each build passed over is shown
  in the status with why, without file paths. Only loading falls back: a
  build that throws after it loaded is logged and shown in the status, and
  TypeScript then indexes from that batch on, so a defect in one build is
  never hidden behind another. On complete files the answers
  stay the same, because the two builds give the same facts there; only an
  open editor's unfinished code is read differently.

`tatzeroko.experimental.rustSemanticBackend` is a separate, opt-in
language-server experiment. It selects the native or WebAssembly Rust semantic
workspace for supported Apex definitions, references, source hover, completion,
signature help and SOQL resolution. In Rust-backed mode, Apex files are indexed
by Rust and the TypeScript workspace receives only non-Apex files; TypeScript
continues to own declaration rendering/publication, LWC, metadata, named
indexes and host integration. Rust projections supply Apex imports and
declaration resolution without writing a second Apex index. Status reports
`duplicateApexIndexing: false` when that ownership boundary holds. A selected
Rust backend never falls back to TypeScript answers: unsupported or unresolved
requests are empty and counted in status. The `typescript` setting is the
production default.

**Local builds.** Use the toolchain and WebAssembly target in
[`rust-toolchain.toml`](../rust-toolchain.toml). Install `wasm-bindgen-cli`
at the version of `wasm-bindgen` in [`Cargo.lock`](../Cargo.lock) and put
`wasm-bindgen` on your PATH. Run `pnpm -C packages/native build:rust` for
the host addon and WebAssembly module.

**Packaging.** `scripts/package-vsix.mjs --target <vsce target>` makes one
VSIX per platform, holding that platform's addon only and the WebAssembly
build: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `alpine-x64`,
`alpine-arm64`, `win32-x64` and `win32-arm64`. Without `--target` the VSIX is
universal, with no addon: VS Code installs it where no target matches, and
there `native` reports that it cannot load. Linux addons name their C library
(`tatzeroko.linux-x64-gnu.node`, `-musl`), as a glibc build does not load on
musl, and the server picks by what Node reports. Glibc builds need 2.28 at
most. A release publishes all nine: `release.extensions.yml` calls
`vsix-targets.yml`, which builds and tests them, and publishes the same files,
checked against the `SHA256SUMS` packaging wrote. Each VSIX's build record
(`<vsix>.json`) names its revision, the Rust toolchain, the `Cargo.lock` hash
and each Rust build's SHA-256.

## Org schemas

Org schemas come from a separate process, never from the language server:

1. **Tatzeroko: Sync Org Schemas** forks `tatzeroko-org-sync` (`language-server/src/org-sync/`) for each bound alias.
2. That process asks the Salesforce CLI for the alias's session (`sf org display --target-org <alias> --json`) and
   only reads: API versions, `userinfo`, Describe Global and object describes, conditional on the last capture. The
   session stays in its memory. The org's `userinfo` must name the org the CLI's authorization names, and the user
   the alias was bound to, before anything is written.
3. It writes a generation, then the pointer to it, into the cache in the extension's global storage
   (`core/src/metadata/schema-cache.ts`), under the org and user IDs. A failure or cancellation before the pointer is
   replaced leaves the previous snapshot in use. One process at a time holds an org and user's lock.
4. The extension then tells the server to reload, and the server reads the snapshots of bound projects
   (`language-server/src/connected/`).

A definition of a field only the org has opens a read-only document, `tatzeroko-org:/<org>/<user>/<generation>/<object>`
(`core/src/metadata/org-documents.ts`). The server renders it from the generation that gave the answer, and the
extension serves it through a content provider; nothing is written for it.
- **One URI, one text:** the text depends only on what a generation fixes, never on the pointer's status, which a sync
  rewrites in place. The offsets core computes while indexing therefore hold for the text the editor is served.
- **Replacement and pruning:** the server keeps the generations it has read in memory, the current ones and the last
  8 replaced (`REPLACED_GENERATIONS`). A definition given before a sync still opens on what it pointed at after the
  sync process prunes that generation from the cache. Past that bound the document says it is no longer held, rather
  than showing another generation.

The CLI keeps and refreshes the credentials; the session lives only in the sync process's memory.
- **Deadlines:** `sf org display` and each request have one (`CLI_TIMEOUT_MS`, `REQUEST_TIMEOUT_MS`), and a
  timeout ends the sync like a cancellation.
- **Redaction:** messages lose anything shaped like a credential and the session's tokens by value.
- **Cache writes:** text holding either is refused.

Local-only features never run the CLI. `@salesforce/core` was not bundled: bundled with esbuild, both 9.6.6
and 8.32.6 failed to load on Node 20.19, which VS Code 1.100's extension host runs, and they add 3.4 MB.

## Beside Salesforce's extensions

`language-server/src/routing.ts` decides per request whether Tatzeroko answers:
not in component scripts (the TypeScript plugin does), and from Apex into
another project only along declared package dependencies or when asked to.

Definition and reference routing does not depend on whether Salesforce's
Apex or LWC extension is installed.
Their servers read only the first workspace folder's `sfdx-project.json`, and
even there leave answers out (measured on apex-recipes: no definition at 234 of
some 3,000 Apex references Tatzeroko resolves). Both extensions answer, and
VS Code merges the results: definitions and references that lead to the same
file and range are shown once, which they do for Apex, as both servers point at
the declared name. Completions and hovers in templates are shown from both.

Salesforce's servers keep their own answers: from a nested project, Salesforce's
Apex server can also lead to a same-named class of the first folder's project.
Hover on Apex types comes only from Salesforce's server, so nested projects
have none. Apex completion there is Tatzeroko's (below).

Apex signature help and completion each have a setting, `auto`, `always` or
`off` (`tatzeroko.apex.signatureHelp`, `tatzeroko.apex.completion`). No server
can see another's answers, so `auto` decides from what is known locally:
- the kind of position, as Tatzeroko reads it;
- what the `salesforce-coverage` suite measured Salesforce's pinned Apex
  server to answer there;
- whether VS Code lists Salesforce's Apex extension. It lists an extension
  once installed and enabled, and drops it when disabled.

`routing.ts` (`shouldAnswerApexFeature`) holds the rule. Salesforce's server
measured no signature help at all, so `auto` answers every call. It measured
no completion in SOQL or of fields in `new SObject(`, so `auto` completes
those everywhere. Apex members, variables and types, a bind included, it
completes in the project it reads (the first workspace folder's root) only,
so `auto` completes them elsewhere or without that extension. Tatzeroko's
Apex completion lists only workspace declarations the code can access, and
the types of its own package and declared dependencies: platform members
(`String.trim`) are not modelled and never offered. Whether that
server actually started is not visible through a documented API, so it is not
assumed: `always` answers everywhere. The extension sends the settings at
start and in `tatzeroko/settings` when they, or the enabled extensions,
change. Rerun `salesforce-coverage` whenever the Salesforce pin moves.

## TypeScript 7

Experimental. TypeScript 7's native server loads no tsserver plugins, so the
extension asks `TypeScriptTeam.native-preview` for its `registerLspMiddleware` API
and corrects definition, hover, diagnostics and module-name completion for the
modules Tatzeroko knows. If the API is missing or changes, or a method cannot be
registered, that method keeps TypeScript's own answer and everything else still
works. TypeScript 7 itself still sees those modules as unresolved, so its own
checking, inference and quick fixes treat imported values as `any`; Tatzeroko
removes the unresolved-module errors, adds the diagnostics it computes for those
imports, and replaces hovers that fell back to `any`.

How the diagnostics are reconciled — which are kept, added, replaced or
removed, and what is not covered — is specified in
[native-typescript.md](native-typescript.md).

The server computes those answers in its own TypeScript 7 session, which reads
unsaved editor text first and the disk otherwise. Changes on disk reach it from
the editor's file watcher, as created, changed or deleted, and are reported to
TypeScript 7 together with the next request's snapshot update, so a burst such
as a branch switch costs one update. Files open in an editor keep their text,
even when deleted on disk. A change to the session's own `jsconfig.json` or
`tsconfig.json` starts a new session; one to a config it `extends` does not.
The answers can only
be as current as the watcher's events: on macOS, VS Code's watcher has been
seen to report nothing for an occasional change, to every extension alike.
Diagnostics are also only as current as TypeScript 7's requests for them: on
Linux, after an imported file was deleted or created again, it has been seen
not to ask again, though told of the file, so the editor kept its earlier
diagnostics while definitions and hovers were current. Why it does not ask is
not known (#123). The `native` suite's diagnostic checks after a change on disk
can fail on Linux for this reason: in 3 of 10 and 1 of 10 runs measured on two
commits, with more coming close to the limit.

## Tests

- Unit tests per package (`pnpm test`), including
  `core/test/adversarial.test.ts`.
- VS Code integration suites (`packages/tatzeroko-vscode/scripts/vscode-test.mjs`),
  each in a throw-away profile: `default`; `rust-native` (the Rust build
  extracting Apex facts, after `build:rust`); `rust-wasm` (the WebAssembly
  build chosen); `rust-fallback` (native chosen in a universal VSIX, which has
  no addon, so WebAssembly is used; only with `--vsix`); `coexistence` (Salesforce's Apex and
  LWC extensions); `native` (TypeScript 7); `salesforce-native` (both, as
  users run them, at pinned versions; `TZ_EXTENSIONS=latest` uses their
  current releases); `salesforce-disabled` (Salesforce's Apex extension
  installed and disabled at launch); `salesforce-coverage`, a measurement run
  only by name, of what Salesforce's pinned Apex server completes and
  signs. `--vsix` runs a suite against an installed VSIX.
- CI (`ci.yml`, every pull request and `main`): lint, build, typecheck, unit
  tests, packed npm packages (also on the oldest Node they support), accuracy
  on pinned public projects, and the VSIX tested installed with `default` on
  Linux (also on the oldest VS Code it supports), plus `salesforce-native` as a
  check that is not required, and the Rust bindings with `rust-native` on Linux
  and Windows (macOS by dispatch, decision 10) and `rust-wasm` on Linux. `vsix-targets.yml`, on pull requests that touch the Rust builds or
  the extension: every per-platform VSIX built, installed and tested where it
  runs. `verify.yml`, by hand before a release: four systems,
  `default` on macOS and Windows, `coexistence`, `native`, `salesforce-native`
  on three systems and with current releases. See
  [releasing](releasing.md).
- Accuracy on public projects: `scripts/accuracy.mjs`, run by CI on every pull
  request; its floors may only be tightened. The
  independent checkers of `oracle/` are archived (see
  [research](research/README.md)).
