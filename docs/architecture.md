# Architecture

This describes the source branch. For the released extension, see the
[product documentation](https://tatzeroko.dev/docs/). Design decisions are in
[`decisions/`](decisions/README.md).

## Packages

| package | published | role |
|---|---|---|
| `packages/core` (`@tatzeroko/core`) | no, private, 0.0.0 | What a Salesforce workspace holds apart from Apex: project discovery from `sfdx-project.json`, metadata, LWC, typings, and `HostWorkspace`, which joins them with the Apex engine it is given. No editor or LSP code. Bundled into the language server by esbuild. |
| `packages/language-server` (`@tatzeroko/language-server`) | npm | An LSP server over core: definitions, references, hover, completion, signature help, document and workspace symbols, type hierarchy and go to implementation, file watching, routing beside Salesforce's servers, the status request, typings for the plugin, answers for TypeScript 7. Builds the server (`dist/index.js`) and the separate org sync process (`dist/org-sync.js`). |
| `packages/typescript-plugin` (`@tatzeroko/typescript-plugin`) | npm | A tsserver plugin that serves the typed declarations (`@salesforce/apex/…`, labels, schema, …) from memory. |
| `packages/native` (`@tatzeroko/native`) | no, private, 0.0.0 | One API over the Rust crates' Node-API addon and WebAssembly module ([decision 8](decisions/0008-rust-workspace.md)). Bundled into the language server like core. The builds themselves are files: the extension names their folder, and the npm package carries the WebAssembly one. |
| `crates/tatzeroko-core`, `-node`, `-wasm` | no, private | The Apex engine, and its Node-API and WebAssembly bindings, which only convert values. |
| `packages/tatzeroko-vscode` | Marketplace | The extension: starts the server, hands typings to the plugin, adds the status command and the TypeScript 7 middleware. |

The extension's VSIX carries the server and the plugin from the workspace, not
from npm (`scripts/package-vsix.mjs`), so the extension and the npm packages of
one release hold the same code. In the VSIX each of the two is bundled with its
dependencies into the files it is loaded from (`dist/index.js`,
`dist/org-sync.js`, and the plugin's `dist/index.js` in its package folder,
where tsserver finds it by name), and no other package is installed.
`ThirdPartyNotices.txt` holds the licence texts of the packages inside those
bundles and the extension's, generated from esbuild's record of what went in;
packaging fails for one that ships none. The same file holds the licence texts
of the Rust crates linked into the VSIX's addon and WebAssembly module, taken
from Cargo's dependency graph for those targets
(`scripts/rust-notices.mjs`), and `ThirdPartyNotices-rust-std.html` is the
pinned toolchain's notices for the standard library. The language server's npm
package carries both beside its WebAssembly build, in `artifacts/wasm/`. The
bundles of the server and plugin
are not minified and there are no source maps, so a stack trace in a log names
its functions.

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

An editor that cannot call `configurePlugin` asks the server, with the
`typingsChannel` initialization option, to serve the same typings on a private
local socket (on Windows, a named pipe both ends authenticate with a shared
secret), which `@tatzeroko/typescript-plugin/standalone` reads in tsserver
([decision 11](decisions/0011-typings-channel.md)).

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
  inside `TYPEOF … END`, dynamic SOQL, a class name declared by two dependencies), there is
  none rather than a likely one.

## The Apex engine

Everything read from Apex source is computed in Rust, in
`crates/tatzeroko-core`, and nowhere else
([decision 9](decisions/0009-rust-first-engine.md)): syntax, facts, types and
their visibility, name and overload resolution, inline SOQL, SOSL `RETURNING` clauses, completion,
signature help, references, and the declarations typings are made from.

| Rust module | Role |
|---|---|
| `syntax` | Lossless lexer, parser with error recovery, re-parsing of the block an edit lies in |
| `facts`, `semantic` | A file's declarations, without its bodies |
| `documents` | The texts open in editors, kept parsed and changed in place |
| `positions` | The syntax around a cursor, inline SOQL included |
| `semantic_db` | The workspace index and the resolver that answers every question |

TypeScript keeps what belongs to the host:

- **`HostWorkspace`** (`core/src/semantic/`) holds the project model and the
  LWC, SObject, named-metadata and link indexes, and sends questions about
  Apex to the engine. It joins the answers across languages: an Apex method
  with its LWC imports, a field in SOQL with its metadata file. The contract
  is `core/src/apex/engine.ts`; `packages/native` implements it.
- **The language server** reads files, schedules work, loads and disposes the
  engine, and reports its failures.
- **Declarations and source maps** (`core/src/typings/`) are rendered from the
  types the engine describes.

How they work together:

- **Objects are asked for.** Metadata decides what an SObject has, and what a
  project sees of it, so the engine asks the host for one object at a time
  while it answers a question, and keeps nothing afterwards.
- **Nothing resolved is kept.** The engine stores each file's declarations and
  the names it mentions, and resolves a question's names when asked. An edit
  therefore invalidates nothing beyond its own file. Whether an edit publishes
  declarations is decided by the document store, which reports whether the
  edit reached anything outside a body. Names and type slots are counted by
  the files and types that hold them, so names typed and deleted are freed
  without a rescan.
- **Uses are found only in the text last indexed.** A question reads
  declaration offsets from the index and names from the text it is given, so
  the two must be one revision. The index keeps each file's length and a hash
  of its text, and asking for a file's uses or labels with any other text,
  such as a file read from disk after it changed but before its watcher event
  is handled, answers nothing. References then leave that file out, mark the
  search incomplete, and queue the file to be indexed again, so the next
  search answers for it.
- **Questions about an open document are answered from the document.** The
  store keeps each open document's tree and, from the first question, the
  tokens the resolver reads, until the document changes. Each opening or
  change gives the document a new generation, which the store never gives
  again, so a document closed and opened at the same version is told apart.
  When an update reads an open document that holds the caller's text, the
  wrapper (`native/src/semantic-workspace.ts`) records its generation. A
  question with that text names the generation and the text's length, and
  the store answers from the document only while it holds both; any other
  question is asked with its text. Large files are therefore not sent, lexed
  or parsed again per question.
- **An outline is the file's facts, nested.** `documentSymbols` lists a
  file's types and members with their names, each name's offset and each
  declaration's range: from its first annotation, modifier or keyword to its
  last token, the doc comment outside. Several declarators of one field
  declaration do not overlap. The facts compute these ranges for every file,
  and the index keeps them beside the name offsets (see items, below). An
  open document's outline is read from the facts the store keeps, with no
  parse; any other text is parsed. The answer claims syntax only: parameter
  types and a trigger's object as written, and `complete: false` when the
  text has syntax errors, as the parser may then have read a declaration into
  another (`semantic_db/outline.rs`).
- **Workspace symbols read the index alone.** `workspaceSymbols` matches a
  query against the simple name of every type and member of every project,
  case ignored: exact names first, then prefixes, then names whose matched
  runs each start a word, then any other in order. Equal ranks follow the
  project root, then the type key, so the order never depends on the order
  of edits. Each symbol carries its project, namespace and package
  directory, and a key (file, type path, member kind, name, ordinal and
  written parameter types) that `workspaceSymbol` looks up again at its
  current offset. A file belongs to its innermost project and package
  directory and is indexed once, so nested and overlapping roots list each
  declaration once. Org schemas never reach the index. The answer stops at
  the caller's limit and says when it cut the list. `holdsText` tells a host
  whether a text is the one indexed for a file before it converts that
  file's offsets (`semantic_db/symbols.rs`).
- **Items name declarations for hierarchy questions.** An item is a type or
  member with a workspace symbol's key, its name's offset and its range,
  read from the index alone: a range moved by an edit is a change of
  positions, never of declarations. `itemsAt` gives the declarations the
  name at a place stands for, each `confirmed`, `ambiguous` or, for a sole
  candidate whose parameter list is unfinished, `incomplete`; a
  declaration's own name stands for itself. `itemOf` finds a key's
  declaration again where it is now, as `workspaceSymbol` does
  (`semantic_db/items.rs`).
- **Outgoing calls are read from the caller's range.** `callsFrom` reads
  the tokens of a declaration's range, a type's without its members and
  inner types, and resolves each call as definitions do. A call's static
  target is `confirmed`, also when abstract; the declarations below the
  receiver's static type that the call may dispatch to are `possible`,
  `via` that target, and a `super.` call dispatches nowhere. Calls of
  several overloads are `ambiguous`, a sole unfinished candidate is
  `incomplete`, and calls that resolve to nothing stay listed as
  `unresolved`, with the platform types they are on as `outside`.
  `complete` is false for a syntax error in the range, or where a call may
  dispatch to a type or method the files do not decide yet. Implicit calls
  (DML-fired triggers, accessors, constructor chaining) are never listed
  (`semantic_db/calls.rs`).
- **Incoming calls are searched one file at a time.** The host asks
  `relations` once for the callee, then `incomingCallsIn` for each file
  that mentions its name, with that file's text. A call that resolves to
  the callee alone is `confirmed`; one that resolves to a declaration the
  callee overrides or implements, on a receiver that is neither `super`
  nor a type's name and whose type may hold a class that runs the callee,
  is `possible`, `via` that declaration, or a platform member as written;
  one that may mean the callee or another, overloads that may dispatch to
  it among them, is `ambiguous`. An interface's method dispatches to a
  method a class below the callee's type inherits for it, as `relations`
  says. A call of an override of the callee is not its call. Each call is
  attributed to the innermost member whose indexed range holds it, or else
  the innermost type, so the text must be the indexed one. Every call of
  the name inside a type the parser reported an error in is `incomplete`,
  whatever it resolves to, as recovery may have read it or attributed it
  wrongly; a file with a syntax error or a call of the name outside every
  type makes the answer incomplete. A call on a receiver whose type the
  files do not decide (`unknownThing.log()`, `make().log()`) is left out
  and leaves the answer complete, as outgoing calls leave it out: listing
  every method of the name would be guessing. Between files the host lets
  the event loop turn at least every 4 ms; once its signal is aborted it
  asks no other file and stops without waiting for reads in flight
  (`semantic_db/callers.rs`, `core/src/semantic/calls.ts`).
- **A reference search is paced and cancelled as incoming calls are.**
  It turns the event loop before its first question that grows with the
  workspace and then at least every 4 ms; once its signal is aborted it
  asks no other question, answers `cancelled` without waiting for reads in
  flight, and the server's `textDocument/references` answers
  `RequestCancelled`. The server's token aborts the signal
  (`core/src/semantic/references.ts`, `handlers.ts`). Every question is
  bounded, so a cancellation waits at most 4 ms plus one: the files that
  mention the name come in pages of 256 (`filesMentioningPage`) and a
  file's places in windows of 64 (`occurrencesWindow`), whose uses are read
  once the last window is; a window that finds the file stale leaves them
  all out. Each turn also lets the work queued in it run before the search
  goes on, since vscode-jsonrpc cancels the token in a setImmediate queued
  then.
- **Type hierarchy reads one level per request.** `supertypes` resolves
  each supertype a type writes from its own file: one candidate is an item,
  several are listed as ambiguous with every candidate, none is outside as
  written. `subtypes` lists the types whose own supertype resolves to the
  type, so a subtype is always of a project that can see it. Neither walks,
  so a cycle in broken code costs nothing. `implementationsAt` lists the
  classes below a type at any depth, abstract ones included: exactly the
  classes `subtypes` reaches level by level, each edge judged from the file
  that writes it, as references judge a use by its own project. Downward answers are complete unless a
  type not listed may still name the type: a supertype it writes is
  ambiguous among candidates that include it, or its list of supertypes was
  cut off where the type could follow (`semantic_db/hierarchy.rs`). At a
  method or property, `implementationsAt` lists the declarations with a
  body that a call runs on the type or one below it: the member itself
  when it has one, and what each class below runs for it (the nearest
  member of its signature with a body in the class or its superclasses,
  interfaces passed over), all `confirmed`; a member below whose
  unfinished parameter list begins as the member's is `possible`, and
  leaves the answer incomplete. So does a class below, not abstract, that
  finds no body among the superclasses the files decide; its supertypes
  outside the workspace are `outside`. A static or private member, a constructor,
  a field or an enum value has none. Completeness reads downwards only:
  what lies above the type holds no implementation of it.
- **Questions and answers cross as JSON**, encoded once for both builds
  (`semantic_db/wire.rs`). The engine's questions about objects to the
  host's callback, and the JSON it answers with, are also handled there
  once (`answer_with_host`); each binding only calls its callback and
  converts errors.
- **Open editors** are sent as UTF-16 edits. The server's `TextDocuments` reads
  each change with its own `offsetAt` (`document-edits.ts`), so both read a
  position alike.

`tatzeroko.experimental.apexFactsBackend` chooses the build, `native` (the
default) or `wasm`; both give the same answers.

- **Loading falls back, visibly.** Where the native addon is missing, refused by
  the platform or fails to start, the server loads the WebAssembly build
  (`apex-backend.ts`). **Tatzeroko: Show Status** says which runs, and why
  another was passed over, without file paths.
- **There is no other engine.** Where neither build loads, or the engine fails
  while it runs, the server logs it, the status shows it, and Apex questions
  get no answer until a rescan starts the engine again. A failure on a file
  changed on disk starts one rescan by itself. LWC and metadata keep answering.
- **A panic fails the call, not the server.** The addon runs each call under
  `catch_unwind` (`tatzeroko-node/src/calls.rs`): the call throws, and the
  objects it held refuse every later call, as what it changed may be
  half-changed. In WebAssembly a panic traps; the instance is discarded with
  every object in it, and the next one made comes from a new instance
  (`native/src/wasm.ts`). Either way the server stops the engine as above
  and replaces the document store. A stack overflow, an allocation failure
  or a panic while unwinding still aborts the native addon. `build:rust
  --fault-injection` builds bindings that panic on demand, which
  `test:faults` uses in both packages.

## Rust builds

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

With the `lwcTemplateNavigation` initialization option, a template's own names
resolve. It is off by default and the VS Code extension does not send it:
Salesforce's LWC server answers the same names with other ranges on the same
lines, so VS Code would list two places for each (`coexistence` suite). For
[LWC lists](https://developer.salesforce.com/docs/platform/lwc/guide/create-lists.html),
core reads the open template at the requested revision. Definitions, hover and
references share a lexical lookup for `for:item`, `for:index` and `iterator:`
bindings. Only the root of a simple dotted expression in text or an unquoted
attribute is resolved. A nested loop's iterable sees the outer scope. A
reference list is conservative because more complex expressions are skipped.
Any other root name is looked up among the instance members written in the body
of the bundle's `name.js` or `name.ts`; a `static` member is not on the
instance. A public member is its `@api` declaration, whose references include
the parents that set it and the reads in the templates directly in the bundle,
whether asked from a template or from the script. A template in a subfolder is
not indexed, so its reads are listed only when asked from it. Inherited members
and scoped slots are not resolved. There is no synthesized script, TypeScript
dependency or additional file access.

Salesforce's servers keep their own answers: from a nested project, Salesforce's
Apex server can also lead to a same-named class of the first folder's project.
Hover on Apex types comes from Salesforce's server, so nested projects have
none from it. A client without that server may ask Tatzeroko for declaration
hover with the `apexDeclarationHover` initialization option, which the VS Code
extension does not send. Apex completion there is Tatzeroko's (below).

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

### Apex document symbols

The outline of an Apex file comes from the Rust engine's `documentSymbols`
question: types, members, one symbol per field declarator, and enum values,
from the file's syntax only, never a resolved name. `range` runs from the
first annotation, modifier or keyword to the last token, without the doc
comment; `selectionRange` is the name. A trigger is an `Event` whose detail is
its object as written. A method's or constructor's detail is its parameter
types as written, `(Integer, String)`, then its annotations, `@IsTest`; an
unfinished parameter list shows the types parsed and ends in `…`, and is
never completed. The handler reads the open document's text, so the store's
kept parse answers, and converts offsets with that document's `positionAt`
without an `await` between. An unfinished parameter list stops where the
next member starts, so `void m(Integer a, String` before an enum shows
`(Integer…` and the enum stays in the outline. Where recovery still reads
the next member into unfinished text, such as a missing `}`, that member is
missing from the outline until the text is finished.

The server registers document symbols dynamically, for `**/*.{cls,trigger}`
with the label `Tatzeroko`, once the first scan has started the engine, and
only while routing leaves the outline to it: it unregisters when the setting
or Salesforce's state hands the outline over, and registers again when it
comes back. LSP has no refresh request for document symbols, and VS Code
keeps a document's outline until the document or its set of providers
changes, so a provider that merely started answering `null` would leave its
last outline in place until the next edit. A registration or its removal
makes VS Code ask again, which the `default` suite checks for a file opened
before the registration. A client without dynamic registration gets the
capability at initialization and `null` outside Apex and where routing
declines.

Salesforce's Apex server computes an outline always, but its client passes
it on only when `salesforcedx-vscode-apex.advanced.capabilities.documentSymbols`
is `enabled`; the default is `disabled` (the `salesforce-coverage-symbols`
suite). The Salesforce Extension Pack also installs
`apex-language-server-extension`, whose server registers an outline
unconditionally: that setting does not affect it, and neither does its own
`apex.enable` (measured with 0.12.0 by the `salesforce-language-server`
suite). `tatzeroko.apex.documentSymbols` is `auto`, `always` or `off`. `auto`
answers unless VS Code lists that extension, or lists Salesforce's Apex
extension with its setting exactly `enabled`
(`shouldAnswerApexDocumentSymbols` in `routing.ts`). Any other value of the
setting, or no such setting, leaves the outline to Tatzeroko, so a setting
Tatzeroko misreads, or one Salesforce renames, gives two outlines rather than
none. VS Code merges every provider's outline and shows each by its label.

Salesforce applies a change of its setting only when its Apex language
server restarts: a change offers a restart that can be dismissed. Tatzeroko
follows the setting at once. Turning Salesforce's outline on leaves no
outline until its server restarts; turning it off shows two until then. To
recover, choose **Restart Only** in Salesforce's prompt ("Clean Apex DB and
Restart? Or Restart Only?"). If the prompt was dismissed, run **SFDX:
Restart Apex Language Server**, or **Developer: Reload Window**. Or set
`tatzeroko.apex.documentSymbols` to `always` (Tatzeroko's outline whatever
Salesforce's state) or `off` (Salesforce's alone).

`auto` yields wherever VS Code lists Salesforce's Apex extension as
installed and enabled, whether or not it is running. With Salesforce's
setting `enabled`, its server may never start: Java is missing, or the folder
has no `sfdx-project.json`, so the extension does not activate. Then `auto`
yields to an outline that never comes, and there is none. Set `always`, as
for completion.

### Apex workspace symbols

`workspace/symbol` lists the Apex types and members of every project whose
simple name matches the query, best first, at most 256
(`WORKSPACE_SYMBOL_LIMIT` in `workspace-symbols.ts`), from the engine's
`workspaceSymbols` question. No project boundary applies, as the query is
asked from no file: `containerName` is the namespace and the types around
the declaration, `beta.Outer.Inner`, and VS Code shows the file's path
beside it. Kinds are those of the outline.

A client that resolves `location.range` (VS Code does) gets symbols with
only a URI and `data: { v: 1, key }`, so no file is read while the query is
typed. `workspaceSymbol/resolve` reads the file's text, asks `holdsText`,
and only then looks the key up again with `workspaceSymbol`, with no
`await` between, so the offset belongs to the text it is converted in. A
file whose text the engine does not hold, as when it changed on disk before
a watcher said so, is indexed again and the symbol comes back without a
range; so does a key no declaration has any more, and `data` the server did
not write. VS Code then opens the file at its first line. A key cannot tell apart two members of one kind, name and
parameter types, which Apex refuses to compile: once an overload before
them moves the ordinal, it names neither. `holdsText` compares a
fingerprint, the length and a 64-bit hash, not the text. A client that cannot resolve gets ranges at once: each file is
read once, eight at a time, the symbols are asked again after the reads,
and those of a file the engine does not hold are left out and the file is
indexed again.

The engine fails on a question it cannot read, and the service stops an
engine that fails, as it cannot tell that failure from a broken engine. So
nothing unreadable reaches it: the service refuses a limit outside 0 to
256 and a key `readSymbolKey` (`workspace/symbol-keys.ts`) does not accept,
such as an ordinal past a u32, and reads a lone surrogate in the query as
U+FFFD, since the engine's JSON reader refuses the escape `JSON.stringify`
writes for one.

The protocol tests cover both kinds of client, the resolve included. The
editor suites cover the resolving client's list; VS Code's own resolve,
when a symbol is chosen, is checked by hand (manual checks 31 and 33).

Salesforce's pinned Apex server advertises no `workspaceSymbolProvider` and
does not answer `workspace/symbol` (the `salesforce-coverage` suite), so
there is no routing and no setting: the capability is static, and VS Code
merges Tatzeroko's list with those of other languages' providers.

### Apex type hierarchy and go to implementation

`textDocument/prepareTypeHierarchy` gives the one type the name at a place
stands for, from the engine's `itemsAt`: only a class, interface or enum
the files decide, so an ambiguous name, a member's, a trigger's and a type
the asking file may not be shown (`canSeeApexDeclaration`) give none.
`typeHierarchy/supertypes` and `typeHierarchy/subtypes` list one level
from `supertypes` and `subtypes`, by the key the item carries in
`data: { v: 1, key }`, checked by `readSymbolKey` before the engine sees
it. A key that names no type any more answers `ContentModified`, which
VS Code does not show; `data` the server did not write answers null.
`range` is the declaration, `selectionRange` its name.

Only types the files decide become items. `name` is the real name and
`detail` the namespace and types around it, then `@IsTest` for a test
class. The prepared item's `detail` also says what the lists cannot:
supertypes that are ambiguous, `Util (ambiguous)`, or resolve to no
workspace type, `Database.Batchable<SObject> (not resolved)` (a platform
or managed type, or one the file cannot see: the answer does not tell them
apart, nor `extends` from `implements`); `supertype list unfinished`;
`subtypes may be missing` when a type not listed may still name it; and
`subscribers may extend it` for a `global` interface, or virtual or
abstract class, of a namespaced project.

`textDocument/implementation` at a type lists the classes below it at any
depth, from `implementationsAt`: `LocationLink`s with the declaration as
target range and the name as target selection range, or the names'
`Location`s for a client without link support. At a method or property it
lists the declarations with a body that a call to it runs, the same way:
the overrides, the member itself when it has a body, and a base class's
method that implements an interface's. The handler lists only the engine's
`confirmed` items. A `possible` one, a member whose unfinished parameter
list begins as the member's, is left out until its list closes. The
handler does not show the engine's `complete` and `outside` either: the
protocol cannot say that more implementations may exist, so none is
guessed. A static or private member gets an empty list from the engine. A
constructor's or a field's name, and an ambiguous one, get null. A
member's `file` is its type's, so the asker is checked against the type
that declares it.

Each edge is judged by the file that writes it, as references judge a use
by its own project, and the asking file must be able to see the type it
asks about. In the type hierarchy a supertype must be one the type's file
may be shown, and a subtype's own file one that may be shown the type;
the engine keeps to these already, and routing is the second check.
Implementations are the classes `subtypes` reaches level by level, each
edge judged in the engine: a class reached through a class of a project it
declares is listed even when its own project does not declare the type's
project, so routing checks only the asker.

Offsets are converted as workspace symbols convert them
(`askInIndexedTexts` in `indexed-texts.ts`): asked once to learn the files,
which are read eight at a time, then asked again, so that the offsets and
`holdsText` come from one turn. What lies in a file the engine does not
hold is left out, and the file is indexed again.

Salesforce's pinned Apex server advertises neither provider and fails
both requests (the `salesforce-coverage` suite), so there is no routing
around it and no setting. VS Code asks only the first type hierarchy
provider of a document and merges implementation providers, sorted by
place, each place once (the `provider-merge` suite). Both capabilities are
static with an Apex-only selector, `**/*.{cls,trigger}` on `file:`, so
scripts keep TypeScript's call hierarchy and implementations (the
`coexistence` suite).

### Apex call hierarchy

`textDocument/prepareCallHierarchy` gives the one declaration with code that
the name at a place stands for, from the engine's `itemsAt`: a method or
constructor, at its declaration, at a call, or at `new T(` where one
constructor is selected, and a trigger's name. An ambiguous or unfinished
name, a type without a declared constructor, a field, and a declaration the
asking file may not be shown (`canSeeApexDeclaration`) give none.
`callHierarchy/outgoingCalls` lists what its code calls, from `callsFrom`,
by the key the item carries in `data: { v: 1, key }`, checked by
`readSymbolKey` before the engine sees it; `data` the server did not write
answers null, and a key that names no declaration any more, or whose file
changed on disk, answers `ContentModified`; the file is then indexed again.
`callHierarchy/incomingCalls` lists who calls it, from the host's search
(`HostWorkspace.incomingCalls`), by the same key.

The engine answers only from the caller's text it indexed, so the server
reads the item's own file first and asks with it. Offsets are converted as
type hierarchy converts them (`askInIndexedTexts`), in the text of each
file the answer names: the call sites in the caller's file, each callee's
range in the callee's. A callee in a file the engine does not hold is left
out. A call's `fromRange` is the identifier written at the site.

Each callee is one row. The call's static target is a plain row, also when
it is abstract or a method of an interface. The declarations below the
receiver's type that the call may dispatch to are rows whose `detail` says
`possible: via Greeter.greet`, then their container. A declaration reached
both ways is one row with the confirmed calls only and `+1 possible via
Greeter.greet` after its container, as two rows of one URI and range would
be one entry in VS Code's tree. Ambiguous calls, calls to one unfinished
method and unresolved calls are left out: the protocol cannot show their
certainty, and the prepared item's `detail` counts them,
`2 unresolved calls not listed`, with `calls may be missing` when the files
do not decide a dispatch yet; calls to unfinished methods are counted by call,
not by callee. Its detail also holds the container and the parameter types
as written.

A static target is judged from the caller's file, as a supertype is: it must
be one the caller's file may be shown (`canSeeApexDeclaration`). A possible
callee is a dispatch edge, as a subtype is, so it is judged from its own
file against the target it goes through: a package that depends on the
caller's package may override a method the caller calls, though the caller's
package does not see it.

Incoming calls give each caller one row, in the order found: a caller whose
calls resolve to the item is a plain row, one whose calls may dispatch to it
says `possible: via Greeter.greet` and lists those calls, and one with both
lists its confirmed calls with `+1 possible via Greeter.greet` after its
container, counting the declarations the possible calls go through.
Ambiguous calls and incomplete ones, to an unfinished callee or in a type
with a syntax error, are left out: a row that has other calls counts them,
`1 unsettled call not listed`, and the server logs every call left out
with the engine's reason. There is no cap: a list cut short would look
whole.

Each call is routed before it is listed or counted. A confirmed call is
kept as a reference to the item would be (`shouldReturnReference`, the item
as the declaration). A possible call through a declaration is a dispatch
edge, judged as outgoing calls judge one: kept when both the caller's file
and the item's file may see the declaration it goes through
(`canSeeApexDeclaration`), so outgoing and incoming calls show the same
pairs. A possible call through a platform member (`Database.Batchable`)
goes through no declaration either file can see, so it is kept as a
reference would be, or with `crossProjectApex`. An ambiguous or incomplete
call goes through no known declaration: it is counted when a reference
would be kept, or when both files see a declaration in the item's family
that a call may reach it through (`relations`, `mayDispatch`). A call
routing hides is neither listed nor counted.

Two limits are accepted. The notes for a possible call through a platform
interface name only the platform member, not which declaration of the
interface the caller's code resolves. A file found incomplete as a whole
(code outside every type) makes the search incomplete without routing:
the marker row may then appear for a file the asker would not be shown,
which errs toward saying callers may be missing.

The search reads files through one snapshot, as references do, and
converts offsets only in texts the engine holds: a caller whose file
changed on disk is left out and its file indexed again, and a search that
read files edited meanwhile runs once more, after which their callers are
left out. Before the search, the prepared item's `detail` says `callers may
be missing` when the files leave the method's override family open
(`relations`), asked only while the engine holds the text the item was read
from. When the search left out anything routing shows, the answer has one
more row, named `Callers may be missing`, whose `detail` says what (`1
ambiguous call · 1 call in types with syntax errors`), at the item's own
range, with kind `Null`, no calls and no `data`, so it expands to nothing.
VS Code sorts the rows by file and range, so it appears among the callers,
not at the end. LSP gives an
incoming answer no field for incompleteness, and VS Code shows neither an
error's text nor anything but "No callers" for an empty list or a
`ContentModified` or `RequestCancelled` answer; a row is what it shows. A
complete search with no caller answers an empty list.

The token aborts the search's `AbortSignal`, so a cancelled request stops at
the next engine question without waiting for the reads in flight, and
answers `RequestCancelled`; the token is read before the search and after
the reads too. Every question the search asks is bounded, so that the event
loop turns at least every 4 ms plus one question: the files that mention
the name come in pages of 256 (`filesMentioningPage`), and a file's
occurrences of the name are read in windows of 64 (`incomingCallsIn` with
`from` and `limit`), whose calls are added once the last window is read. A
window that finds the file stale leaves all of its calls out.

Salesforce's pinned Apex server advertises no call hierarchy and fails the
request (the `salesforce-coverage` suite), so there is no routing around it
and no setting. VS Code asks only the first call hierarchy provider of a
document, so the capability is static with the Apex-only selector,
`**/*.{cls,trigger}` on `file:`, and TypeScript's call hierarchy stays
alone in scripts (the `coexistence` suite).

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
Diagnostics are also only as current as TypeScript 7's requests for them: with
the TypeScript 7 extension 1.0.2 on Linux, after an imported file was deleted
or created again, it has been seen not to ask again, though told of the file,
so the editor kept its earlier diagnostics while definitions and hovers were
current. The same happens without Tatzeroko installed, and was not seen with
1.1.0, which the `native` suite pins (#123); what changed between them is not
known. 1.0.2 is still used, and its TypeScript 7.0 stays covered by the server's
tests, which run on 7.0.2.

## Tests

- Unit tests per package (`pnpm test`), including
  `core/test/adversarial.test.ts`.
- VS Code integration suites (`packages/tatzeroko-vscode/scripts/vscode-test.mjs`),
  each in a throw-away profile: `default`; `rust-native` (the native
  Apex engine, after `build:rust`); `rust-wasm` (the WebAssembly
  engine chosen); `rust-fallback` (native chosen in a universal VSIX, which has
  no addon, so WebAssembly is used; only with `--vsix`); `coexistence` (Salesforce's Apex and
  LWC extensions); `native` (TypeScript 7 at a pinned version);
  `salesforce-native` (both, as users run them, at pinned versions);
  `salesforce-disabled` (Salesforce's Apex extension
  installed and disabled at launch); `salesforce-language-server` (with the
  Apex language server the Extension Pack also installs); `salesforce-coverage`, a measurement run
  only by name, of what Salesforce's pinned Apex server completes, signs and
  navigates, and `salesforce-coverage-symbols`, the same with its document
  symbols enabled; `provider-merge`, a measurement run only by name, of how
  VS Code combines two providers of one navigation feature. `TZ_EXTENSIONS=latest` runs a pinned suite with the extensions'
  current releases instead. `--vsix` runs a suite against an installed VSIX.
- CI (`ci.yml`, every pull request and `main`): lint, build, typecheck, unit
  tests, packed npm packages (also on the oldest Node they support), accuracy
  on pinned public projects, and the VSIX tested installed with `default` on
  Linux (also on the oldest VS Code it supports), plus `salesforce-native` as a
  check that is not required, and the Rust bindings with `rust-native` on Linux
  and Windows (macOS by dispatch, decision 10) and `rust-wasm` on Linux. `vsix-targets.yml`, on pull requests that touch the Rust builds or
  the extension: every per-platform VSIX built, installed and tested where it
  runs. `verify.yml`, by hand before a release: four systems,
  `default` on macOS and Windows, `coexistence`, `native` pinned and with the
  current TypeScript 7, `salesforce-native` pinned on three systems and with
  current releases, `salesforce-language-server` likewise on Linux. See
  [releasing](releasing.md).
- Accuracy on public projects: `scripts/accuracy.mjs`, run by CI on every pull
  request; its floors may only be tightened. The
  independent checkers of `oracle/` are archived (see
  [research](research/README.md)).
