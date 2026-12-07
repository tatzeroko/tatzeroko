# Changelog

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
