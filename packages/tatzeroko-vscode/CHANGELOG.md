# Changelog

## 0.3.2

### Reliability

- **TypeScript 7 mode no longer switches itself off when its sessions close during a request.** Tatzeroko closes its
  TypeScript 7 sessions on purpose: when declarations gain or lose a module, and after five idle minutes. A request
  answered at that moment failed and counted as a failure. Three in a row switched Tatzeroko's TypeScript 7 answers
  off until the window was reloaded. Such a request now answers nothing, as before, without counting as a failure,
  and sessions are no longer closed for idleness while a request runs. This was a known limitation of 0.3.1
  ([#102](https://github.com/tatzeroko/tatzeroko/issues/102)).
- In TypeScript 7 mode, an unexpected failure of a request for Tatzeroko's corrected diagnostics or script answers is
  logged in the **Tatzeroko** output, once per kind of failure, instead of being dropped silently. Cancellations and
  requests made while the server restarts are not logged. TypeScript 7's own answer is kept,
  as before.

### Fixed

- Find All References across declared package dependencies. Asked at an Apex declaration, references left out uses in
  projects whose package declares a dependency on the declaring package, and asked from a use, they left out uses in
  other dependent projects. The answer no longer depends on where the question is asked. Projects that declare no
  dependency stay out unless `tatzeroko.experimental.crossProjectApex` is on. Asked from such a project, where go to
  definition gives nothing, references now give nothing too, rather than that project's own uses.
- Folders moved, renamed or deleted on disk, for example by `git mv` or a branch switch, are followed. Their files were
  missing from navigation, references, hovers and generated types until the window was reloaded. A deleted folder
  whose name looks like a file's, such as `classes.bak`, no longer keeps its files indexed.
- Workspace folders added after start are indexed, and removed ones are forgotten.
- TypeScript 7 mode: scripts created, changed, deleted or renamed outside the editor, for example by `git`, a metadata
  retrieval or a coding agent, reach Tatzeroko's TypeScript 7 session. Before, Tatzeroko kept their old contents and
  showed stale errors such as "Cannot find module" beside TypeScript 7's own until its session restarted. A change to
  the components' own `jsconfig.json` or `tsconfig.json` starts a new session; a config it `extends` is not followed.
  Opening a script another tool has just created no longer counts as a TypeScript 7 failure.
- Hovers on an imported Apex method keep the paragraphs, line breaks and tags of its ApexDoc comment. `@description`
  is read as the description, and `@throws` (or `@exception`), `@example`, `@see` and `@deprecated` are shown as
  such, with an example's code kept as written. Before, the comment ran together into one paragraph and `@example`
  code lost its lines. Other tags, such as `@author`, are left out, and an `@word` in the text, such as an annotation,
  is shown as code.
- TypeScript 7 mode is recognised when it is switched on by the deprecated setting
  `typescript.experimental.useTsgo`, which VS Code's TypeScript extension still reads when `js/ts.experimental.useTsgo`
  has no value.

### Changed

- Switching TypeScript 7 on or off now asks to reload the window, which Tatzeroko needs to follow the switch in
  component scripts. Until then, **Tatzeroko: Show Status** reports the mode still in use and that the setting has
  changed.

### Known limitations

The limitations of 0.3.1 remain, except [#102](https://github.com/tatzeroko/tatzeroko/issues/102), and:

- Folder moves the editor does not report are not followed. VS Code on Linux has been seen not to report a folder
  moved out of a folder created after it started, so the old place stays indexed. A component or class then found at
  both places gets no answer, rather than a guessed one. **Developer: Reload Window** indexes the folders again
  ([#125](https://github.com/tatzeroko/tatzeroko/issues/125)).
- TypeScript 7 mode: after a module an open script imports is deleted or created on disk, TypeScript 7 sometimes does
  not ask for the script's diagnostics again, so the editor keeps the earlier ones, such as a "Cannot find module"
  for a module that now exists. Definitions and hovers are current. This has been seen only on Linux, in about one
  run in five of Tatzeroko's tests; why TypeScript 7 does not ask is not known. **Developer: Reload Window** starts
  TypeScript 7 again, which reads the files afresh ([#123](https://github.com/tatzeroko/tatzeroko/issues/123)).
- TypeScript 7 mode: go to definition from a component's template into its script has been reported to find nothing.
  It has not been reproduced yet; disabling the TypeScript 7 extension was reported to restore it
  ([#105](https://github.com/tatzeroko/tatzeroko/issues/105)).
- TypeScript 7 mode: each time Tatzeroko replaces its TypeScript 7 session, the language server keeps about 100 kB.
  Sessions are replaced when the set of declared modules changes, when the components' `jsconfig.json` or
  `tsconfig.json` changes, after five idle minutes and after a failure
  ([#121](https://github.com/tatzeroko/tatzeroko/issues/121)).
- Beside Salesforce's LWC extension, go to definition on a component attribute can list the same `@api` member twice
  ([#118](https://github.com/tatzeroko/tatzeroko/issues/118)).
- An Apex or component file opened from outside the workspace is indexed and stays indexed after it is closed. A copy
  of a workspace class can then make that class ambiguous, without answers, until the window is reloaded
  ([#110](https://github.com/tatzeroko/tatzeroko/issues/110)).

## 0.3.1

### Reliability

- **TypeScript 7 mode no longer grows without limit.** Each hover and diagnostics request kept a TypeScript 7 snapshot
  that was never released, so the language server and the TypeScript 7 process grew with every request until the
  session closed. Each session now keeps only its newest snapshot. On NPSP, a large public project, 20,000 requests
  left the language server's heap at 73 MB instead of 3.7 GB and the TypeScript 7 process at about 275 MB instead of
  2.2 GB, and closing a session takes under a millisecond instead of 1.5 s. Each request now waits for the release,
  which adds a fraction of a millisecond.
- A project file that cannot be read for a reason other than being missing, such as a permission, is logged once with
  its error code instead of being skipped silently.

### Fixed

- Inline SOQL ends at its own closing bracket: a `]` inside a string (`'a]b'`), a comment or an indexed bind
  (`:ids[0]`) no longer ends the query early, so the fields and keywords after it get definitions and hovers again.
  Text that only looks like a query inside an Apex string gets no SOQL answer.
- Text such as `title="<c-card>"` in a template is an attribute's value, no longer a use of the component.
- MIN and MAX roll-up summaries of a date or date/time field are a `Date` or `Datetime` in Apex and a string in the
  declarations components see, instead of a number. A roll-up whose summarized field cannot be found gets no type.

### Performance

Measured against 0.3.0 on public Salesforce projects. Gains depend on a project's size and shape: large projects gain
most, small ones little, and a single Apex hover or definition changes little.

- Apex references and generated declarations spend less time working out which project a file belongs to and what an
  object looks like from it. Reference searches took 17–62% less time, depending on the project, and generating
  declarations about half the time or less on the two largest projects measured.
- Label references: on a project with about 2,000 labels, finding references to a label took about an eighth of the
  time, and going to a label's definition about half.
- TypeScript 7 mode: a hover that leads from a generated declaration back to its Apex or metadata source no longer
  resolves the real path of every generated file. On NPSP these hovers went from about 3.4 ms to under 1 ms.

### Known limitations

The limitations of 0.3.0 remain, and:

- TypeScript 7 mode needs a TypeScript 7 build with a compatible API, and it is tested on current VS Code versions.
  Older VS Code versions may be offered an earlier preview without that API. Tatzeroko then answers navigation in
  scripts itself, and **Tatzeroko: Show Status** reports "TypeScript 7 without its API".
- TypeScript 7 mode: when the set of modules Tatzeroko declares changes while a request is being answered, that
  request gets no typed answer. Three such requests in a row, with no other request answered between them, switch
  Tatzeroko's TypeScript 7 answers off until the window is reloaded (**Developer: Reload Window**). 0.3.0 behaves the
  same. To be fixed in 0.3.2: [#102](https://github.com/tatzeroko/tatzeroko/issues/102).

## 0.3.0

### Added

- Typed `@salesforce/apex/…` imports held in memory: parameter and return types of `@AuraEnabled` methods, including
  wrapper classes, enums and records, with go to definition into the Apex method. Nothing is written to the project.
- Labels, custom permissions, static resources, message channels and schema imports are typed; a label's hover shows
  its text, a field's its type. Completion of their module names.
- Go to definition and references across Apex, LWC scripts and templates, Aura, Visualforce, flows, layouts, Lightning
  pages and custom metadata records.
- Inline SOQL in Apex: go to definition and hover for fields, relationship paths, child-relationship subqueries and the
  `FROM` object.
- Templates: completion and hover for component tags and `@api` attributes.
- Several Salesforce projects in one workspace, each with its own namespace; packages' declared `dependencies` are
  followed by default. `tatzeroko.experimental.crossProjectApex` reaches undeclared projects.
- Experimental support for the TypeScript 7 native preview.
- **Tatzeroko: Show Status**.

### Changed

- Runs beside Salesforce's Apex and LWC extensions without answering twice; nested projects, which those do not read,
  are answered by Tatzeroko.
- No native dependencies: the 0.2.0 grammar loaded on only some platforms.
- Answers in a project's own namespace come only from that project and the projects it declares as dependencies.
  Unrelated projects in the same namespace need a declared dependency.
- A module or component that two declarations claim equally gets no answer instead of one chosen arbitrarily.
- In generated declarations, a name that nothing declares is `any` instead of a record, so standard objects without
  metadata or describe files, such as `Account`, are `any`. Names with an SObject suffix such as `__c` stay records.

### Fixed

- Errors shown in open scripts before the declarations arrived now clear without an edit.
- A language server that fails to start is reported, and closing VS Code waits for it to stop.
- TypeScript 7 mode: activation times out instead of hanging; diagnostics are no longer hidden by their position,
  only the import errors of modules Tatzeroko declares are removed; an unused `@ts-expect-error` is judged with
  Tatzeroko's types.
- Answers and diagnostics for a document that changed while they were computed are dropped, and superseded
  declarations are skipped.
- TypeScript 7 mode: a change made while declarations update is no longer lost, a replaced session no longer
  answers, `jsconfig.json` is read without altering its strings, and a file that cannot be read keeps its index.
- The TypeScript plugin keeps file watchers and module resolution current, and reads only Jest's module functions
  as module references.
- Apex: `SELECT COUNT()` is an `Integer` and aggregate queries are `List<AggregateResult>`; comparisons in call
  arguments and loop variables without braces resolve correctly.
- Commented-out metadata and script code, and imports inside strings, are no longer read as references.
- Fields of an unknown type are no longer typed `String`, and private or protected `@AuraEnabled` methods are left
  out of component modules.

### Known limitations

- No Apex completion and no hover on Apex types in nested projects (Salesforce's Apex server reads only the first
  workspace folder's project).
- Standard objects and fields without metadata files, `TYPEOF` and dynamic SOQL are not resolved.
- A class name defined by two declared dependencies: both are listed, members are not resolved.
- TypeScript 7: imports are typed in hover and diagnostics only, not in TypeScript's own checking.

Earlier releases: [GitHub releases](https://github.com/tatzeroko/tatzeroko/releases).
