# Native TypeScript diagnostics: correctness and completeness rules

In native mode (TypeScript 7's preview server, `js/ts.experimental.useTsgo`),
Tatzeroko corrects the diagnostics TypeScript 7 reports for a component
script. TypeScript 7 cannot see the declarations Tatzeroko keeps in memory, so
it treats those imports as unresolved and as `any`. The correction removes the
resulting import errors, adds what a program with Tatzeroko's types finds, and
lets that program decide `@ts-expect-error`.

This page states what the implementation does today, rule by rule, with the
file and condition each rule comes from. It is a specification of the code,
not a design. Where the code does not decide a question, it is listed under
[Open questions](#open-questions) rather than answered here.

Two layers are involved:

| Layer | Code | Role |
|---|---|---|
| Extension middleware | `packages/tatzeroko-vscode/src/native-typescript/` | Intercepts `textDocument/diagnostic`, requests the typed report, merges it with TypeScript 7's. |
| Server overlay | `packages/language-server/src/native-overlay/` and `packages/language-server/src/requests.ts` | Runs a second TypeScript 7 session over the same files with Tatzeroko's declarations, and answers `tatzeroko/diagnostics`. |

The rules for definition, hover and module-name completion are out of scope
here; they are described in [architecture.md](architecture.md#typescript-7).

## When the correction runs

**N1. Native mode is read once, at activation.** `usesNativeTypeScript()`
(`native-typescript/index.ts`) reads `js/ts.experimental.useTsgo`; the
deprecated `typescript.experimental.useTsgo` counts only when the current name
has no value at any scope, including language-specific overrides. Switching the
setting later does not rewire the middleware: the extension offers a reload
(`decorateTypeScriptSwitch`).

**N2. The preview API is optional.** `activateNativeTypeScript()` waits at most
`ACTIVATION_TIMEOUT_MS` (10 s) for `TypeScriptTeam.native-preview` to activate
and uses it only when `registerLspMiddleware` is a function. Otherwise
diagnostics are TypeScript 7's own; Tatzeroko answers navigation in scripts
itself and the status says so.

**N3. Each method falls back alone.** `decorateNativeTypeScript()` registers
`textDocument/definition`, `hover`, `completion` and `diagnostic` through
`register()`, which catches a throw per method. A preview that drops one method
loses only that method's correction; the others and activation stay.

**N4. The correction is pull-based.** It runs only when TypeScript 7 requests
`textDocument/diagnostic`. Tatzeroko does not ask TypeScript 7 to re-check a
document. On Linux, preview 1.0.2 has been observed not to ask after an imported
file was deleted or re-created, leaving earlier diagnostics in place
(`docs/architecture.md`, #123).

## The base report

**B1. Only a full report is corrected.** `correctDiagnostics()` returns
`result` unchanged when it has no `items` array or the request names no
`textDocument.uri`. An LSP report without `items` — for example an "unchanged"
report identified by `resultId` — passes through untouched, and
`relatedDocuments` are never corrected.

**B2. TypeScript 7's report is the base.** Every item TypeScript 7 reported is
kept unless a removal rule below applies. There is no message-, severity- or
source-based filtering.

**B3. An empty report is still corrected.** `items: []` is a full report, so
the typed report is requested and typed-only diagnostics can appear even when
TypeScript 7 reported nothing.

## The typed report

**T1. It is requested for each full report with a document URI.** The
middleware returns TypeScript 7's result without requesting
`tatzeroko/diagnostics` when `items` is absent or `textDocument.uri` is missing.
After those guards, it sends `tatzeroko/diagnostics` with `{ uri }` for the
full report, whether or not TypeScript 7 reported items (`diagnostics.ts`).

**T2. A missing typed report is not an error.** `HelperRequests.send()`
(`helper-requests.ts`) returns `null` when the language client is not running,
on `ConnectionInactive`, `PendingResponseRejected`, `RequestCancelled`,
`ServerCancelled` or `ContentModified`, and on any other failure; an unexpected
failure is logged once per method and kind. The middleware then keeps
TypeScript 7's report, minus the removals that do not need the typed report.

**T3. The server answers `null` when it cannot vouch for an answer.**
`decorateDiagnostics()` (`packages/language-server/src/requests.ts`) returns
`null` unless the overlay exists, the document is open in the server's
`TextDocuments` store, and its URI is a `file:` URI that converts to a path.
It captures the open
document's version, asks the overlay, and returns `null` if the overlay
answered `undefined` or the document's version changed while it ran.

**T4. The typed report holds semantic diagnostics of one file only.**
`queryDiagnostics()` (`native-overlay/queries.ts`) calls
`program.getSemanticDiagnostics(scriptFile)`. Syntactic, compiler-option,
global and suggestion diagnostics of the typed program are not part of it.

**T5. Each typed diagnostic has five fields.** The server sends `code`,
`message` (`diagnostic.text`), `severity` and the start/end offsets converted
with `document.positionAt`. Severity is TypeScript's category mapped as
`[warning, error, hint, information]`; an unknown category becomes `error`
(`SEVERITY_BY_CATEGORY`, matching TypeScript's own language server). There is
no `source`, `tags`, `relatedInformation`, `codeDescription` or `data`.

## Version agreement

**V1. Version means the editor's open document.** `documentVersion(uri)`
(`diagnostics.ts`) reads `vscode.workspace.textDocuments`; it is `undefined`
when the document is not open there.

**V2. Additions and the `@ts-expect-error` decision require the same version.**
The version is read before awaiting the typed report and compared after it. If
it changed, or was never known, `isSameVersion` is false.

**V3. On version skew, nothing is added and TypeScript 7's `@ts-expect-error`
verdict stands.** Module-name errors are still removed (see M5); no range or
message is translated between versions.

**V4. A missing typed report has the same effect as skew for additions and
TS2578.** The base report, after module-name removal, is returned.

## Removal: unresolved modules

**M1. Only three codes are candidates:** TS2307, TS2792 and TS7016
(`UNRESOLVED_MODULE_CODES`).

**M2. The range's text must name a declared module.** `isDeclaredModuleAt()`
(`native-typescript/modules.ts`) reads the text at the diagnostic's range from
the current open document, strips one leading and one trailing `"` or `'`, and
requires an exact, case-sensitive key in the project's `modules`
(`Object.hasOwn`). No path matching, `paths` lookup or subpath expansion is
done. A range that includes anything else, or a name differing in case, does
not match.

**M3. The document's project is the deepest containing root.**
`findProjectOf()` compares the lower-cased file path against
`${root.toLowerCase()}/`; projects are ordered longest root first. A file
outside every project has no project, so nothing is removed.

**M4. The document must be open.** The text is read through
`vscode.workspace.textDocuments`; for a document not open there,
`isDeclaredModuleAt()` returns false.

**M5. Removal does not depend on the typed report or its version.** This filter
runs on every corrected full report, including when the helper failed or the
document changed during the request. A stale item whose range now covers a
declared module name is removed.

**M6. Removal happens before additions.** A removed item does not prevent a
typed item with the same key from being added.

## Removal and addition: `@ts-expect-error`

**U1. TS2578 is dropped only when the typed report can judge it.** The
condition is a same-version typed report that does not itself contain a
diagnostic with code 2578 at the same range (`UNUSED_DIRECTIVE_CODE`,
`typedKeys`).

**U2. Matching is by code and range, never by message.** `diagnosticKey()` is
`` `${code}:${start.line}:${start.character}:${end.line}:${end.character}` ``.
The message's wording, severity and source are ignored.

**U3. An empty typed report drops every TS2578.** `typedKeys` is then an empty
set, so no reported unused directive is confirmed.

**U4. Without a typed report for the same version, TS2578 is kept as
TypeScript 7 reported it.** This is the conservative choice: TypeScript 7 can
make the directive look unused when the import is `any`.

## Removal: implicit `any` parameters and bindings

**A1. TS7006, TS7019 and TS7031 are dropped only where the types give a type.**
The middleware sends the position of the name in each of TypeScript 7's items
with these codes in `tatzeroko/typedParameters` (a rest parameter's last
character, its range starting at `...`); the server answers, for each, whether
the typed program gives it a type (`queryTypedAt()`). A type naming `any` or
`never` (`any[]`, what an untyped rest parameter or `x = []` reads as), one
that is only `null` or `undefined`, and one TypeScript shortened do not count,
so an error that is legitimate with the declarations in place is kept. The
typed report's lacking the error is not used: its program's configuration may
differ from TypeScript 7's.

**A2. Only a report with a declared module's import error is asked about.**
Without one (M2), nothing shows that TypeScript 7 lacks a declaration in this
file, and each of these errors is kept.

**A3. Without an answer for the same version, they are kept.** A missing typed
report, a `null` answer or an edit meanwhile keeps every one.

A parameter or binding whose type holds `any` anywhere keeps its error, though
TypeScript 7 might not report it with the declarations. So does one in a script
that reaches a declared module only through another script (A2).

## Additions

**P1. Typed diagnostics are added only for a same-version typed report.**
`missingItems()` returns `[]` when the report is `null`.

**P2. An item is added when its key is absent from the surviving TypeScript 7
items.** The key set is built after removals, so a diagnostic TypeScript 7
reported and Tatzeroko removed does not block its typed counterpart.

**P3. Added items are rebuilt with five fields:** `code`, `message`, `range`,
`severity` and `source: "ts"`. Severity is mapped from the server's name
(`error`=1, `warning`=2, `information`=3, `hint`=4) and defaults to `error`.
Any `tags`, `relatedInformation`, `codeDescription` or `data` the typed report
might have carried is not forwarded — the server does not send them (T5).

**P4. Order is preserved:** surviving TypeScript 7 items in their original
order, then added typed items in the typed report's order.

**P5. Duplicate typed items are not collapsed.** Two typed diagnostics with the
same code and range are both added if that key is missing from the base.

## Report identity

**I1. An unchanged report is returned as the same object.** `isUnchanged`
requires equal length and reference equality item by item. This matters to the
middleware contract: a corrected report is a new object and a new array, an
untouched one is the original `result`.

## What the typed report is computed from

The typed report is only as complete as the overlay session behind it. These
rules decide which text and which declarations that session sees.

**O1. Declarations are virtual files, never written.** `setTypings()`
(`native-overlay/index.ts`) expands every project's typings into
`state.virtualFiles` and sorts projects deepest root first. Nothing is written
to the workspace.

**O2. A module-map change restarts every session.** `modulesKey()` compares
`[root, modules]` by value; when it changes, `closeAllSessions()` runs because
a session's config maps the modules it started with. A change to declaration
contents with the same map only marks sessions stale, and the next snapshot
rereads every file.

**O3. The nearest config wins.** `findCompilerConfig()` (`native-overlay/config.ts`)
walks from the script's folder up to and including the project root and returns
the first `tsconfig.json`, then `jsconfig.json`, in the nearest folder that has
one. No config, or no project, means the overlay answers nothing.

**O4. The config is served as an overlay.** `createConfigOverlay()` parses the
user's JSON-with-comments and returns JSON with the same content, whose
`compilerOptions.paths` maps every Tatzeroko module to its declaration and then
spreads the user's own `paths` last, so the user's mapping wins. `parseJsonc()`
returns `undefined` for text that is not a JSON object; the session then does
not start.

**O5. Reading order is virtual declaration, then unsaved editor text, then
disk.** `createVirtualFileSystem().readFile` (`native-overlay/virtual-fs.ts`)
serves the config overlay, then `state.virtualFiles.get(file)`, then
`openText(file)`; `undefined` lets the compiler read the disk.

**O6. Salesforce's Apex stubs are hidden from the session.** Under
`${projectRoot}/.sfdx/typings/lwc/apex`, `fileExists` answers false and
`getAccessibleEntries` answers empty, because a `.d.ts` ambient module would
beat the config's path mapping. Elsewhere, an open editor file exists even when
the disk does not have it.

**O7. Disk changes reach the next snapshot, never the current one.**
`recordFileChanges()` (`native-overlay/file-changes.ts`) records nothing while
no session runs. For a running session, a file open in the editor is marked
changed (never deleted); other paths are recorded by kind, with two
exceptions: paths in `node_modules` or hidden folders are skipped (except
`.sfdx/typings`), and creating a path that does not match
`READ_BY_TYPESCRIPT_PATTERN` (`/\.(?:[cm]?[jt]s|json)$/`) records it as a
possible folder, scanned on the next snapshot (`created-folders.ts`, which
itself skips `.`-prefixed and `node_modules` folders). A created or changed
file on disk while closed is reported as both created and changed, because
watchers do not reliably tell the two apart.

**O8. Open text outranks disk, including deletions.** `recordFileChanges()`
marks an open path changed; when a folder is deleted, its open files are
reported created again. `openFilesMissingOnDisk()` adds open files of a new
session that do not exist on disk.

**O9. A change to a session's own config restarts sessions; one to an
`extends` config does not.** `recordFileChanges()` compares each change (and
each deleted folder) with the session's config path and calls
`closeAllSessions()` on a match. Config inheritance is not resolved, so a
change to a file reached only through `extends` is not detected as a config
change.

**O10. Every query updates the session first, in a fixed order.**
`snapshotUpdates()` (`native-overlay/session.ts`) sends deletions in their own
update first, then changed (with created, if any) or an empty change. A new
session's first update also names the config in `openProjects` and sends
`invalidateAll`, followed by open-only files as changed and created when there
are any; a stale session reports created files, when there are any, before
`invalidateAll`.

**O11. Queries are serialized and bounded.** `runQuery()`
(`native-overlay/scheduler.ts`) runs one query at a time, times out after
`timeoutMs` (default 10 s) and closes every session on timeout or failure; the
work itself is not cancelled. A query whose sessions were closed on purpose
(new modules, disposal) answers `undefined`, is not counted as a failure and is
not logged. After 3 consecutive failures the overlay answers nothing for the
rest of the session, because only a successful query resets the counter.

**O12. Sessions are closed when they stop earning their memory.** The idle
timer (default 300 s, `idleMs`) closes all sessions after the last query; new
modules, a session-config change, a failed snapshot release and disposal close
them too. A replaced snapshot is released only after its successor exists; a
release the server refuses is freed by closing the session once the query has
answered.

**O13. A session needs a compatible preview API.** `createNativeApi()`
(`native-overlay/native-api.ts`) reads the package's version and uses
`dist/api/async/api.js` only for the versions it was written against. 7.0.x
releases are used as they are. 7.1.x releases go through an adapter: every
file system callback is decided (the server's own disk named with
`serverFS.useOS`, nothing ever written), the first snapshot is created and
later ones derive from it, `fileChanges` is sent as `fileNotifications`, and
`ensurePrograms` is set, without which 7.1 answers from the text before the
change. Any other version, previews of 7.1 included, answers nothing: a later
API can ignore what it no longer knows, so its shape alone is not trusted.

## Not covered

These are the parts a reader should not assume. Some are deliberate
conservatism, some are consequences of the design; the code does not label
which is which.

**X1. TypeScript 7 errors that the typed program would not report are kept.**
The exceptions are TS2578 (U1) and TS7006, TS7019 and TS7031 (A1). An error caused by an `any`
from an unresolved module — one that would disappear or change once the import
has its real type — is otherwise not matched against the typed report. There is
no rule that removes an error merely because the typed program lacks it.

**X2. Related information and tags are not reconciled.** TypeScript 7's items
keep whatever they carried. Added items carry none (T5, P3). Nothing merges,
re-bases or de-duplicates `relatedInformation` across the two reports.

**X3. Report forms other than a full `items` report are untouched.** An
"unchanged" report, `resultId` bookkeeping and `relatedDocuments` are outside
the correction (B1). Diagnostics for related documents are TypeScript 7's own.

**X4. Version skew is not repaired.** No range, message or item is translated
between versions. On skew the report keeps TypeScript 7's items (minus
module-name errors) and gains nothing (V3).

**X5. "Complete" is not signalled when the typed report is missing.** The
editor is shown TypeScript 7's report minus the declared-module errors. There
is no marker, retry or partial-report flag; a typed-only error is simply absent
until a later request succeeds.

**X6. The typed program contributes semantic diagnostics only.** Its syntactic,
compiler-option, global and suggestion diagnostics are never added, even though
TypeScript 7's own report may include such diagnostics and they are kept as
reported (T4, B2).

**X7. Only the requested document is covered.** There is no project-wide
diagnostic pass and no per-file report for files TypeScript 7 did not ask
about. Each file is corrected independently.

**X8. Files outside a project, without a compiler config, or not open have no
typed report.** They keep TypeScript 7's report, with no module-name removal
(M3, M4, O3).

**X9. Module-name matching is literal.** One pair of quotes is stripped; the
result must equal a module key exactly. Case differences, subpaths, trailing
whitespace, a range that covers more than the specifier, and resolution through
`paths` or `package.json` are not handled (M2).

**X10. `.jsx` and `.tsx` disk events are not reported.**
`READ_BY_TYPESCRIPT_PATTERN` matches `.js`, `.ts`, `.cjs`, `.mjs`, `.cts`,
`.mts`, `.d.ts` and `.json`, but not `.jsx`/`.tsx`. Creating such a path
records it as a possible folder and ignores it unless it is a folder holding
matching files; changing one is ignored (O7).

**X11. No re-check is requested.** A correction happens only inside a
TypeScript 7 diagnostic request (N4). If TypeScript 7 does not ask, the editor
keeps whatever it last showed.

**X12. Matching is code and range only.** Two diagnostics with the same code
and range are the same diagnostic whatever their messages, severities or
sources (U2). Across the two reports, errors that differ only by message
collapse to one; two identical typed items are not collapsed (P5).

## Open questions

These are questions the code does not answer. They are not policies; each is
listed so a maintainer can decide, and each would become its own issue.

1. **Should a TypeScript 7 error caused by `any` be removed?** X1 keeps it. The
   issue that prompted this page names it as an unstated case. No condition in
   `diagnostics.ts` distinguishes such an error from a legitimate one, so
   removing it would need a new rule, not a reading of this code.
2. **Should TS2578 be kept when the typed report is missing or stale?** U4
   keeps it, which can show a false "unused directive" warning. There is no
   evidence in the code that this is intended rather than conservative.
3. **Should module-name errors be removed on version skew?** M5 removes them
   using the current document's text and the older report's range. No version
   check guards this filter.
4. **Is `source: "ts"` on added diagnostics intended?** P3 hard-codes it. It
   makes added items indistinguishable from TypeScript's own in the UI.
5. **Is semantic-only the intended completeness boundary?** T4/X6. If a typed
   syntactic error should replace TypeScript 7's, the report shape and the
   merge would both need to change.
6. **Can a partial typed report wrongly drop TS2578?** U1 trusts any non-null
   same-version report. Whether semantic diagnostics can be absent because of
   an earlier syntactic error in the typed program is not established here.
7. **Is the `.jsx`/`.tsx` omission intended?** X10. Component scripts are
   `.js`, but the comment on the pattern says "Scripts, declarations and
   configs", which reads broader than the expression.
8. **Should duplicate typed diagnostics be collapsed?** P5 adds both; no code
   or comment says whether the typed report may contain duplicates.
9. **Which project should own a file when roots overlap or differ in case?**
   M3 uses the deepest lower-cased root prefix. The choice is implemented but
   not stated as a rule anywhere else.

## Tests and probes

The `default` suite's `overlayDiagnostics.test.ts` and `nativeActivation.test.ts`
(`packages/tatzeroko-vscode/src/test/default/`) check the merge and the
activation without TypeScript 7; their test names carry the identifiers below.

| Rule | Evidence |
|---|---|
| N1, N2 | `nativeActivation.test.ts` (`default` suite): the two setting names, an API without middleware, no preview, a failed activation and the timeout. The `native` suite runs with the preview's API present and follows a switch in its status. |
| N3 | `overlayDiagnostics.test.ts`. |
| N4 | `overlayDiagnostics.test.ts`: registering sends the server nothing. That TypeScript 7 asks is its own behaviour (#123). |
| B1–B3, T1, M1–M6, U1–U4, V1–V4, P1–P5, I1 | `overlayDiagnostics.test.ts`. The `native` suite's "hides only the import errors of modules that exist" (M), `assertTypedProbe` (U) and disk-helper test (P) check them with TypeScript 7; `docs/manual-testing.md` check 2. |
| T2 | `helper-requests.test.ts` (failures become `null`) and `overlayDiagnostics.test.ts` (M5: what a `null` report leaves). |
| A1–A3 | `overlayDiagnostics.test.ts`, `native-overlay.test.ts` and the `native` suite's "keeps only the implicit any errors that the types leave". |
| T3, T5 | `packages/language-server/test/typed-diagnostics.test.ts`. |
| T4 | `packages/language-server/test/native-overlay.test.ts`, "checks scripts against Apex types, over sfdx stubs, without writing", expects the semantic TS2339 at `gone`. |
| O1–O13 | `packages/language-server/test/native-overlay.test.ts` (config, user `paths`, unsaved text, declarations, created/changed/deleted files, folders, open files of deleted folders, config restart, no config/project/API) and `overlay-snapshots.test.ts` (snapshot order, release, idle close, failure counting, deliberate closes). |
| X1–X5, X9, X12 | These limits are pinned by `overlayDiagnostics.test.ts`, so changing one is deliberate. |
| X6–X8, X10, X11 | Limits with no test of their own: they are what the code leaves out. |

The `native` suite needs the `TypeScriptTeam.native-preview` extension and runs
only through `packages/tatzeroko-vscode/scripts/vscode-test.mjs native`. With
preview 1.0.2 on Linux, its disk-change diagnostic checks could fail for the
preview's own reason (#123), not for a rule here.
