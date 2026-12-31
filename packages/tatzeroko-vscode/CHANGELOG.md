# Changelog

## 0.4.2

A maintenance release with one fix to Apex types in Lightning web component scripts.

### Fixed

- A component script could keep the Apex types from before an edit made while no script was open, until the types
  changed again. This was reproduced in a folder without `jsconfig.json`, after every script had been closed for a few
  minutes.

## 0.4.1

A maintenance release: fixes to references, navigation and TypeScript 7 mode, a smaller VSIX that starts faster, and
the licence notices of the compiled Rust code.

### Reliability

- A Windows path with an unpaired UTF-16 surrogate no longer makes Apex questions fail.
- A TypeScript project that reloads keeps one layer of the plugin instead of gaining one at every reload.

### Fixed

- **Find All References on fields and objects** now lists uses in inline SOQL and in the `RETURNING` clause of SOSL,
  by relationship name (`Case__r`), with a namespace prefix from dependent projects, and in reports, report types and
  record type picklist values. A use whose object the files do not decide is uncertain.
- **Find All References** on a constructor lists the `new`, `this(…)` and `super(…)` calls that run it. Method
  references include Jest tests that name the method with its namespace, and calls that pass an inline query as one
  record.
- Custom fields declared on `Activity` are known through `Task` and `Event`. `FROM` completion offers `Task` and
  `Event`, not `Activity`.
- A `?.` bind in SOQL has definition, hover and references. A `TYPEOF` clause no longer hides the fields outside it.
- A name in `extends` or `implements` resolves to the type. A bare name in an inner class no longer resolves to an
  instance member of the outer class. An unresolved interface no longer leaves superclass questions undecided, and
  types in an inheritance cycle are no longer confirmed.
- Outgoing calls leave out SOSL words and list generic constructions as unresolved.
- A declaration such as `Integer x = ;` is a syntax error.
- Component scripts and templates are read correctly around nested template literals, a regular expression after a
  condition, and `<!--` in an attribute value.
- Generated types keep the value type of a map with a generic key.
- **Move to a new file** on a function that calls an imported Apex method works on TypeScript 5.7 and later.
  Refactorings, pastes, code fixes and renames that would write the path of a generated declaration are not offered.
  **Go to Type Definition** on a label or schema module leads to its metadata.
- With TypeScript 7, false implicit `any` errors on typed, destructured and rest callback parameters are dropped.

### Performance

- The server and plugin are bundled into the VSIX, which installs no other packages. The first activation after an
  install took a median of 286 ms, from 531 ms, on a busy macOS arm64 machine (21 paired runs).

### Changed

- With the default `auto`, the Apex outline is left to Salesforce's `apex-language-server-extension` when it is
  installed and enabled, so the outline is no longer listed twice.
- The VSIX carries the licence texts of its bundled JavaScript packages and of the Rust crates and standard library in
  its native and WebAssembly builds.

### Known limitations

- LWC modules in a component's subfolders are not indexed ([#392](https://github.com/tatzeroko/tatzeroko/issues/392)).
- A nested SFDX project does not see the SObject declarations generated for the outer one
  ([#393](https://github.com/tatzeroko/tatzeroko/issues/393)).
- Some TypeScript answers can still name a declaration file that exists only in memory
  ([#394](https://github.com/tatzeroko/tatzeroko/issues/394)).
- Go to definition from a template to its script can find nothing with TypeScript 7
  ([#105](https://github.com/tatzeroko/tatzeroko/issues/105)).

## 0.4.0

This release replaces the engine that reads Apex with one written in Rust. It adds Apex document symbols, workspace
symbols, type hierarchy, go to implementations and call hierarchy. Apex completion and signature help answer where
Salesforce's Apex extension does not, under the default setting.

### Reliability

- **A defect in the Apex engine ends only Apex answers.** A panic in the native or WebAssembly engine fails that
  request. Components and metadata keep working. Apex questions get no answer, and the log and **Tatzeroko: Show
  Status** say why. A rescan starts a new engine and document store.
- **Failed rescans.** A rescan's Apex engine that fails while it loads frees its memory. The store of parsed open
  documents survives an engine failure unless the failure reached the store. Open documents are freed as soon as the
  server stops or replaces its store.
- **Edits and snapshots during a scan.** An edit to an open flow, layout or other metadata file made during the first
  scan or a rescan is kept, instead of being replaced by the text read before it. An org schema snapshot set, replaced
  or cleared while the server started or rescanned is kept.
- **Folders moved back.** When the editor reports only a folder's arrival, files elsewhere with the same names are
  checked on disk, and those that no longer exist are forgotten. A component no longer stands at two places.
- **Files outside the workspace.** An Apex or component file opened from outside every workspace folder is ignored,
  whether opened, edited, changed on disk or closed. An older copy of a class opened to compare no longer makes the
  workspace's class ambiguous.
- **Stale files in references.** Find references leaves out an Apex file that changed on disk before the change was
  indexed. The file is indexed again at once, so the next search finds its uses.
- **TypeScript 7 mode.** A replaced session's snapshot is released when the overlay abandons the session. The overlay
  holds at most the current session's snapshot, and a refused release no longer keeps one snapshot per request.
  TypeScript 7 mode works with TypeScript 7.1, which version 1.1 of the TypeScript 7 extension bundles. Before, typed
  answers stopped after three failed starts.
- **Cancelled references.** A cancelled Find All References in Apex stops within 10 ms: 95% of cancellations answered
  within 7.3 ms on NPSP. It no longer searches the whole workspace first, and the server answers the cancellation.

### Fixed

- **Inline SOQL navigation.** Go to definition and hover read inline SOQL from tokens. Comments and nested parentheses
  no longer hide a query's object, and a comment inside a query no longer hides its fields. A bind that continues on the
  next line is read as Apex throughout. A query still being typed, with no closing `]` yet, ends where Apex resumes,
  such as at the next member declaration or statement. A bare name in a query, such as a field in `WHERE Name = :name`,
  is no longer read as an Apex variable, member or class of the same name.
- **Unfinished code.** An unfinished statement no longer hides the members after it. An unfinished `extends` or
  `implements` list is treated as open while it is typed, so completion in an unfinished `extends` clause offers
  protected members of other classes. Members of nested types stay completable when an unfinished method body would
  otherwise swallow their declarations.
- **Declarations and hovers.** Hovers for Apex methods and named metadata come from the declarations the engine records,
  not from parsing generated text. A label whose text spans lines keeps its documentation. Find all references on an
  interface method also lists the calls of a superclass method that a class below the interface inherits to implement
  it.
- **Local variables and names.** The `private set;` and `public get;` of a property, and the events of a trigger such as
  `before insert`, are no longer read as local variables. A local or loop variable declared as `Case` is typed, so its
  fields resolve. Go to a static field, rather than an inner class of the same name, in expressions such as
  `Service.lastCallData.value`.
- **Child relationships.** A child relationship is answered exactly when the lookup it comes from is answered.
  Relationships whose lookup a dependency declares navigate, including a managed subquery such as `(SELECT ns__Label__c
  FROM ns__Gadgets__r)`. A subquery naming its parent, such as `(SELECT Quantity__c FROM Invoice__c.Lines__r)`, looks up
  its fields on the child object. A record's child relationship, such as `invoice.Lines__r`, is defined and typed as a
  list of the child object, and gets no answer when two lookups name it. When a `.sfdx` describe also declares a lookup,
  its relationship is listed once in completion.
- **SObject fields and metadata.** Go to definition on a field name in `new Account(Name = value)` leads to the field,
  never to a variable of the same name. Go to a field whose metadata gives no type, such as a retrieved standard field,
  from `contact.Title` and from `new Contact(Title = …)`, as from SOQL. Go to definition on a namespaced custom field
  from outside its namespace selects exactly the field's name.
- **Quick actions, workflows and layouts.** A quick action's fields link to the object that its `<targetObject>` names,
  not to the object in its file name. A workflow field update with a `<targetObject>` links the updated field to the
  parent record that relationship refers to, and leaves that object open, since the file does not name it. In a layout,
  quick action, other object metadata or flow whose tags do not balance, a field's object is left open and its link is
  uncertain.
- **Generated declarations.** A namespace spelt with different letter case in two projects is one namespace when
  `@salesforce/apex` declarations are generated, as in the org. An SObject has a separate shape for each resolution
  context, so a method imported from a dependency types the object with the fields that project sees. A generated
  declaration's go to definition selects the name in its source file, even where the generated spelling differs in
  length. `calculateTransitiveDependencies` in `sfdx-project.json` is honored: a package directory that sets it lists
  only its direct dependencies, and Apex in the packages those depend on is navigable.
- **Lightning Web Components.** Go to definition on a component attribute that sets an `@api` member answers with the
  member's whole declaration as its target. Beside Salesforce's LWC extension, both extensions answer with the same
  place, which VS Code shows once.
- **References during edits.** Find references keeps one revision of each file while files change during the search. An
  edit to a file during the search makes the search run once more. If that file is edited again, its locations are left
  out rather than misplaced. If the document asked about changes, the server answers `ContentModified`. If the client
  cancels, the server answers `RequestCancelled`.

### Performance

- **Projects with triggers.** Apex names resolve faster in projects with triggers. Resolving every name of NebulaLogger,
  which has 9 triggers, took 20% less time (1,214–1,246 ms before, 972–996 ms after) and NPSP 6% less, on one machine.
- **Lookups.** Where nothing is found at the cursor, only the tokens around the cursor are read to look for a custom
  label. Hover, definition and other questions about an open document read only the tokens around the cursor, not the
  whole text. Signature help and completion read only the member around the cursor, not every body in the file. The
  local scan lowercases a declaration's first word once, and reads a word only once its tokens look like a declaration.
  Answers are unchanged. On NebulaLogger, the 95th percentile of go to definition fell from 2.7–2.8 ms to 1.4–1.5 ms,
  and of hover from 2.7–2.8 ms to 1.4–1.5 ms.
- **Workspace start.** Files are read while the previous batch is indexed, not in turn. A workspace closed while it is
  still loading no longer indexes a batch read after the close. Answers and memory are unchanged. Projects with many
  generated SObject classes read each batch of classes in one call to the Apex engine, and on its threads in the native
  build.
- **Reference search.** Up to 8 files ahead of the one being searched are read from disk together. Answers are
  unchanged. Files changed on disk but not yet indexed are still left out and indexed again.
- **Edits.** Only the edited block is re-parsed when it has syntax errors, as code being typed does, instead of the
  whole file. An open document is indexed after an edit from the facts its store already read, instead of reading the
  file again.

### Changed

- **One engine, written in Rust, reads Apex.** Navigation, references, hover, completion, signature help and the
  declarations of Apex imports come from it. The native build runs where the extension has a build for the platform.
  Elsewhere the WebAssembly build runs, and the npm package carries that build.
- **Engine setting.** The experimental setting `tatzeroko.experimental.apexFactsBackend` chooses the build: `native`
  (the default) or `wasm`. Reload the window after changing it. If the native build cannot load, Tatzeroko uses
  WebAssembly. If neither build loads, or a build fails later, Apex has no answers, and components and metadata keep
  working.
- **Show Status.** Tatzeroko: Show Status names the engine in use and says why another was passed over. It lists each
  package dependency with the version it pins and the workspace source standing in for it. Local source is never
  reported as the pinned release, so compatibility stays unknown. It shows each org binding's snapshot, when the
  snapshot was captured, and why a binding has none.
- **Apex answers keep their order.** Apex answers come in the order of a fresh scan, whatever was edited before. Classes
  of the same name, subclasses and implementations, and the types completion offers no longer depend on the order of
  earlier edits.
- **Members the compiler cannot reach.** Apex members that the compiler would not let the code reach are no longer
  offered: private members of other classes, protected members outside subclasses, and members of another namespace that
  are not global. Go to definition, hover, references and overload choice now agree with the compiler.
- **Field conflicts.** An SObject field that package directories in reach declare differently gets no answer. Before,
  the answer was the declaration of whichever file was read last. Declarations that differ only in letter case still
  agree, and a describe file no longer fills in such a field.
- **Standard objects.** A standard object such as `Account` is typed as a record in generated declarations when the
  project has no metadata or describe file for it. A name that is not a standard object stays `any`.
- **Wired Apex methods.** With the decorator types of `lwc` 8 and later, a wired Apex property or handler whose type is
  not `{ data?, error? }` of the method's result is an error. Before, any type was accepted. Calling the method directly
  still returns its result. The LWC typings that Salesforce's extension installs still accept any wired type.
- **Methods with unfinished parameter lists.** A method whose parameter list is still being typed has unknown
  parameters. It never decides an overload or an override. Find references says its results may be incomplete. Signature
  help and completion show its parameters followed by `…`. Its `@salesforce/apex` module accepts any parameters.
- **Project boundaries.** Completion and signature help stay within the asking project and the packages it declares, as
  definitions and references do. A file in a project with no dependency on another gets none of that project's members
  or signatures. A chain of an Apex expression, such as `Holder.inst.`, stays within the project boundary at every step.
  Types of undeclared projects, including supertypes and field types, resolve only when
  `tatzeroko.experimental.crossProjectApex` is on.
- **Inner types.** An inner Apex type is judged by the types that enclose it too. A `global` inner type of a
  non-`global` outer type no longer crosses namespaces, and an inner type is `@NamespaceAccessible` only when its outer
  types are.
- **Lightning Web Components in other namespaces.** A component of another namespace is offered only when its
  `.js-meta.xml` has `isExposed` set to true. A missing or unreadable `.js-meta.xml` exposes nothing. Use in the same
  namespace is unchanged.
- **Changed setting scope.** The description of `tatzeroko.experimental.crossProjectApex` now lists go to definition,
  references, completion, signature help and every type an expression goes through, such as a field's type or a
  supertype. Packages listed under `dependencies` in `sfdx-project.json` are followed without this setting. Reload the
  window after changing it.
- **Removed settings.** None. Every setting of 0.3.2 is still present.

### Added

- **Document symbols in Apex.** The outline of a class or trigger lists its types, members, enum values and one symbol
  per field declarator. The outline comes from the file's syntax alone. A method shows its parameter types and
  annotations as written, and a trigger shows its event on its object. The server offers the outline once the workspace
  is first indexed. The setting `tatzeroko.apex.documentSymbols` decides whether Salesforce's outline is used instead.
- **Workspace symbols in Apex.** Go to Symbol in Workspace lists the types and members of every project whose name
  matches, best first and at most 256 results. Each result shows its namespace and enclosing types. A result's range is
  read when the result is chosen, so no file is read while the query is typed. Salesforce's Apex server offers no
  workspace symbols, so there is no setting for them.
- **Type hierarchy in Apex.** Show Type Hierarchy on a type lists the types it directly extends or implements, and the
  types that directly extend or implement it, across the projects that may see each other. The prepared type's detail
  says what is left open: a supertype that may mean several types or none in the workspace, a supertype list cut off,
  subtypes that may be missing, and a global type of a namespaced package that subscribers may extend. Salesforce's Apex
  server offers neither type hierarchy nor go to implementations, so there is no setting for either.
- **Go to implementations in Apex.** On a class or interface, Go to Implementations lists the classes below it at any
  depth. On a method or property, it lists the declarations with a body that a call to it runs: its overrides and, for
  an interface method, the methods that implement it. Only what the files decide is listed.
- **Call hierarchy in Apex.** Show Call Hierarchy on a method, constructor or trigger, at its declaration or at a call,
  lists what its code calls across the projects that may see each other. A call's static target is a plain entry. A
  declaration that the call may run instead, below the receiver's type, is marked `possible: via` that target. Incoming
  calls list each caller once. A caller whose calls may dispatch to the method through a supertype's declaration is
  marked `possible: via` that declaration. Ambiguous calls, calls to unfinished methods and unresolved calls are not
  listed. The prepared item's detail counts them, and it says `callers may be missing` when the files leave the method's
  overrides open. When the incoming search leaves calls out, an entry named `Callers may be missing` among the callers
  says what it left out. A cancelled incoming search stops at the next file. Call hierarchy applies to Apex files only,
  so TypeScript keeps its own in scripts.
- **Apex completion.** Completion offers members after `.` (inherited and accessible ones, statics on a type, SObject
  fields from metadata), variables, members and types where an expression starts, and types after `new`. Under `auto`,
  Tatzeroko answers where Salesforce's Apex extension does not: in nested projects, in other workspace folders, or
  without that extension. If Salesforce's Apex server cannot start, for example without Java, choose `always`.
- **Apex signature help.** Signature help for methods and constructors declared in the workspace shows the overload and
  the parameter at the cursor. Platform methods get none. The overload that the arguments written so far fit is marked,
  also while the call is still open. A cast argument such as `(Contact) null` decides between overloads. Go to
  definition and find references choose the overload the same way.
- **Field initializers.** Signature help and member completion work inside field initializers, such as `static final
  Service S = Service.make(`. Completion offers names there too, and offers static names only in a static field.
- **Inline SOQL completion.** Completion offers objects after `FROM`, fields and relationship paths, and child
  relationships in subqueries, from the project's metadata and describe files. It also offers field names in `new
  Account(`, and variables in a bind, where Salesforce's Apex extension does not answer.
- **More inline SOQL.** A field read directly on an inline query, as in `[SELECT Id FROM Account LIMIT 1].Name`, goes to
  that field on one record of the queried object. The object after `FROM` opens its describe file when only a describe
  file declares it. An aggregate wrapped in another function, such as `FORMAT(MIN(CloseDate))`, is typed
  `List<AggregateResult>`.
- **Org schemas (experimental).** Bind a Salesforce project to an org with `tatzeroko.experimental.orgBindings`, which
  maps a folder to a Salesforce CLI alias. Run **Tatzeroko: Sync Org Schemas** to describe that org's objects into
  Tatzeroko's own cache. The sync runs in a separate process. It only reads, uses the Salesforce CLI's session for the
  alias, stores no credentials, and can be cancelled. A failed or cancelled sync keeps the snapshot in use.
- **Org schema snapshots.** Snapshots are kept per org and user. An alias that later names another org or user is not
  followed until it is confirmed. Fields from a snapshot are those the user could see, and local metadata always comes
  first.
- **Standard objects in org schemas (experimental).** `tatzeroko.experimental.orgSchemaObjects` lists the standard
  objects that the sync describes, besides every custom object. Each one is a request per sync.
- **Read-only documents.** Go to definition on a field that only the snapshot has opens a read-only `tatzeroko-org:`
  document. The document shows the snapshot generation that gave the answer, and it still opens after a later sync
  replaces that generation.
- **Reload Org Schemas.** **Tatzeroko: Reload Org Schemas** sends the org bindings and the schema cache to the language
  server again. **Tatzeroko: Sync Org Schemas** runs it at the end of each run, and a change to
  `tatzeroko.experimental.orgBindings` does the same. It does not contact an org.
- **New settings.** `tatzeroko.apex.signatureHelp`, `tatzeroko.apex.completion` and `tatzeroko.apex.documentSymbols`
  each take `auto` (the default), `always` or `off`. `auto` answers where Salesforce's Apex extension does not answer.
  For document symbols, `auto` follows Salesforce's `salesforcedx-vscode-apex.advanced.capabilities.documentSymbols`
  setting. Salesforce applies a change to that setting only when its Apex language server restarts, so choose **Restart
  Only** in its prompt, or run **SFDX: Restart Apex Language Server**.
- **New experimental settings.** `tatzeroko.experimental.apexFactsBackend` (`native` or `wasm`),
  `tatzeroko.experimental.orgBindings` and `tatzeroko.experimental.orgSchemaObjects` are described in their entries
  above.
- **New commands.** **Tatzeroko: Sync Org Schemas** and **Tatzeroko: Reload Org Schemas** are new. **Tatzeroko: Show
  Status** is unchanged in name.

### Known limitations

- On Windows, a file path holding a lone UTF-16 surrogate stops Apex answers until the workspace is scanned again
  ([#302](https://github.com/tatzeroko/tatzeroko/issues/302)).
- Find All References on a custom field does not list its uses inside inline SOQL, as in 0.3.2
  ([#321](https://github.com/tatzeroko/tatzeroko/issues/321)).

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
