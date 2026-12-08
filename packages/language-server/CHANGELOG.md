# Changelog

## 0.3.2

### Patch Changes

- 5bd3021: Keep the paragraphs, line breaks and tags of ApexDoc comments in the types of Apex methods imported into components.

  Hovers on an imported Apex method ran an ApexDoc comment together into one paragraph. They showed `@description` as text, and attached `@throws`, `@example` and `@see` to the parameter or return text before them, so an example's code lost its lines. Descriptions now keep their paragraphs and line breaks, and `@description` is read as the description. `@throws` (and `@exception`), `@example`, `@see` and `@deprecated` become the JSDoc tags of the same name, and an example keeps its code as written. Other tags, such as `@author`, are left out, and banner lines of asterisks are ignored. An `@word` in the text, such as an annotation, is shown as code, since TypeScript would otherwise take it for a tag.

- 191cd87: Follow folders moved, renamed or deleted on disk, and workspace folders added after start.

  Moving or renaming a folder, for example with `git mv` or a branch switch, removed its files from Tatzeroko's index until the window reloaded. The editor reports a moved folder as one event, and nothing added its files back at the new place. Navigation, references, hovers and generated types for those files were then missing. A deleted folder whose name looks like a file's, such as `classes.bak`, kept its files indexed. Both are now followed, reading only the folder that changed. In TypeScript 7 mode, scripts in a folder moved or copied in reach Tatzeroko's session too.

  A workspace folder added after the server started was never indexed, and a removed one stayed indexed. Added folders are now scanned, alone, and removed folders are forgotten. With the `workspaceRoot` option set, the indexed folder stays that one.

- 7bb8290: Follow files changed outside the editor in TypeScript 7 mode.

  Tatzeroko's TypeScript 7 session learned only of edits in the editor. A script created, changed, deleted or renamed on disk while closed, for example by `git`, a metadata retrieval or a coding agent, kept its old contents for Tatzeroko, which then showed stale errors such as "Cannot find module" beside TypeScript 7's own until the session restarted. Changes on disk now reach the session with the next request, together however many arrive, and files open in an editor keep their unsaved text, even when deleted on disk. A change to the session's own `jsconfig.json` or `tsconfig.json` starts a new session (a config it `extends` is not followed), and opening a file another tool has just created no longer counts as a TypeScript 7 failure.

- 83f008f: Keep TypeScript 7 mode on when its sessions close during a request.

  Tatzeroko closes its TypeScript 7 sessions on purpose: when declarations gain or lose a module, when the server shuts down, and after five idle minutes. A request reading a session at that moment failed, was logged as an error and counted as a failure. Three in a row switched TypeScript 7 mode off until the server restarted. Such a request now answers nothing, as before, without being logged or counted, and the next request starts a new session. Sessions are no longer closed for idleness while a request runs. Real failures, such as timeouts and server errors, still count.

- dcc588d: Fix Find All References across declared package dependencies.

  Asked at an Apex declaration, references left out every use in a project whose package declares a dependency on the declaring package, and asked from a use, they left out uses in other dependent projects. A use in another project now counts when its own package declares the dependency, so the answer no longer depends on where the question is asked. Uses in projects that declare no dependency stay out unless `tatzeroko.experimental.crossProjectApex` is on, and asked from such a project, where go to definition gives nothing, references now give nothing too.

- 65e1123: Keep running when an editor refuses to watch files for the server.

  The server asks the editor to report files changed on disk. An editor other than VS Code that refused stopped the server with an unhandled error. The refusal is now logged, and the server keeps answering; files changed outside the editor are then not followed.

## 0.3.1

### Patch Changes

- b3b52d5: Faster Apex references and declarations on large projects.

  Finding references in Apex, and generating the declarations that components use, spend less time working out which project a file belongs to and what an object looks like from it. Measured against v0.3.0 on public projects, reference searches took 17–62% less time depending on the project, and generating declarations took about half the time or less on the two largest (NPSP and NebulaLogger). Small projects gain little, and a single hover or definition changes little. Answers are unchanged: what is kept about objects is forgotten whenever object metadata, describe files or the workspace's projects change.

- 2b4f710: Faster label references on projects with many labels.

  Labels, custom permissions, static resources and message channels are now found by name instead of by checking every one in the workspace. On a project with about 2,000 labels (NPSP), finding all references to a label took about an eighth of the time, and going to a label's definition about half. Projects with few labels gain little. Answers are unchanged.

- 7e4cf88: Component tags written inside an attribute value are no longer read as components.

  A template's start tags are now read one after another, with their attributes, so text such as `title="<c-card>"` is an attribute's value and gives no navigation, references or diagnostics for a component that is not used there. Real tags keep their positions and attributes.

- 8ae9ede: Faster hovers on generated declarations in TypeScript 7 mode, and unreadable files are reported.

  Mapping a hover's generated declaration back to its Apex or metadata source no longer resolves the real path of every generated file in turn; it looks for the path as written and resolves links only when that fails, once per project folder. On NPSP such hovers went from about 3.4 ms to under 1 ms; other hovers change little. A file that cannot be read for a reason other than being missing, such as a missing permission, still gives no answer, but is now logged once with its error code instead of being ignored silently.

- 7755199: Fix memory growth in TypeScript 7 mode.

  Each hover or diagnostics request in `native` mode took a new TypeScript 7 snapshot and never released the previous one, so the language server and the TypeScript 7 process grew with every request until the session closed. Each session now keeps only its newest snapshot and releases the one it replaces. On NPSP, 20,000 requests now leave the server's heap at about 73 MB instead of 3.7 GB, and the TypeScript 7 process at about 275 MB instead of 2.2 GB; closing a session takes under a millisecond instead of 1.5 s. Each request now waits for the release, which adds a fraction of a millisecond.

- d8b67bb: Roll-up summary fields take the type of what they summarise.

  COUNT and SUM roll-ups stay numbers. MIN and MAX roll-ups of a date or date/time field are now a `Date` or `Datetime` in Apex and a string in the declarations components see, instead of a number. A roll-up whose summarised field cannot be found from its own project, or whose operation or field type is not one Salesforce allows, gets no type rather than a guessed one.

- 4fd392e: Inline SOQL queries end at their own closing bracket.

  A `]` inside a string (`WHERE Name = 'a]b'`), a comment or an indexed bind (`:ids[0]`) no longer ends a query early, so fields, objects and keywords after it get definitions and hovers again. Whole bind expressions are Apex, including method calls and their arguments (`:m.get(key)`). Text that only looks like a query inside an Apex string, and a query that is not closed yet, get no SOQL answer.

## 0.3.0

### Minor Changes

- d84422f: Hover in Apex for labels and inline queries: a label shows its text; a field in `[SELECT …]` its object and type, also along relationship paths and in child subqueries; a child relationship what it holds; the object after `FROM` that it is an object. Salesforce's Apex server shows nothing at these places, so the hovers do not overlap.
- c34f5b5: Go to definition from Apex follows a package's declared dependencies (`dependencies` in `sfdx-project.json`) into other projects of the workspace by default. Classes of packages that are not declared dependencies are still reached only with `tatzeroko.experimental.crossProjectApex`.
- 8f6f901: Go to definition from Aura, Visualforce, flows, layouts, custom metadata records and Lightning pages to the Apex, fields and components they name. Object-only schema imports (`@salesforce/schema/Product__c`) are typed and lead to the object. Label and schema module names lead to their metadata rather than to generated declarations, and generated declarations no longer appear in auto-imports. Template attributes map to `@api` properties as the LWC compiler maps them. In Apex, `Type name` reads `Type` as a type even beside a variable of the same name, and code outside package directories (recipes, scratch-org configuration) resolves its project's classes in the project's namespace. Hover on schema imports names the field or object.
- 1e7d9c3: Typed Apex declarations held in memory, with go to definition into Apex and fields, references across Apex and components, isolated Salesforce projects, and no native dependencies.
- c58b8c5: Custom labels, custom permissions, static resources and message channels: typed imports that show a label's text and lead to its XML, completion of their module names, and references from Apex, components, Aura, Visualforce, flows and formulas, with dynamic `Label.get` calls reported as undecided. Imported schema fields are typed and lead to their metadata. Template attributes lead to the `@api` members they set, and back. References to custom metadata fields include the records that set them. Package dependencies resolve through `packageAliases` and package IDs. The server reports its status for troubleshooting.
- c6cdc52: Go to definition in inline SOQL: fields lead to their metadata, along relationship paths (`Parent__r.Total__c`), and the object after `FROM` to its object. Bind expressions (`:name`) stay Apex. Names in a query are no longer resolved as Apex names, which could lead to a class or variable of the same name. In child-relationship subqueries (`(SELECT … FROM Kids__r)`), the relationship leads to the lookup that names it and fields to the child object's fields.
- 9468ec3: Completion in Lightning web component templates: component tags (`c-…`, and `ns-…` for a namespaced project's components) and a component's `@api` properties as attributes, named as the LWC compiler maps them.
- ac06d51: Hover in Lightning web component templates: a component's tag shows its module and attributes, and an attribute the `@api` declaration it sets, with its doc comment. Like template completion, it answers only where Salesforce's LWC extension does not: without it, or in projects other than the one it reads.

### Patch Changes

- 36749f4: Apex: go to definition and references are answered also with Salesforce's Apex extension installed. They were left to its server within the first workspace folder's project, but it leaves some references unanswered (on apex-recipes, 234 that Tatzeroko resolves, such as `DMLRecipes.upsertAccountViaDatabaseMethod(…)` and `Iterable<RecordPage>`). Where both lead to the same place, VS Code shows it once. The name a local variable declares no longer leads to a class spelled alike (`String jsonResult` to `JSONResult`).
- c54168e: Templates: completion, hover and go to definition of components and their `@api` attributes are always offered, also with Salesforce's LWC extension installed. They were left to that extension in the first workspace folder's project, where its server does not always answer (for example components in an `lwc` folder directly inside a package directory, or attribute hovers). Where both answer, VS Code shows both completions and hovers.
- 372d556: With the TypeScript 7 native preview, hover on a label or schema import shows its type and its text (the label's value, or which field it is and what kind), as hover with TypeScript's own server already does.
- ca20658: Go to definition and references in Apex are answered in nested Salesforce DX projects when Salesforce's Apex extension is installed. That extension's server reads only the first workspace folder's project, so leaving nested projects to it left them without answers.
- 339528f: Inline SOQL follows standard relationships (`Account.AccountNumber`) through the describe files Salesforce's extension writes to `.sfdx/tools/sobjects`, and these definitions are no longer withheld when Salesforce's Apex extension is installed: its server answers nothing inside queries.
- 04388e6: Fewer wrong answers.

  Answers in a project's own namespace come only from that project and from the projects it declares as dependencies. Where two declarations claim a module or component equally, Tatzeroko gives no answer instead of picking one.

  Typing and navigation:

  - Generated declarations type a name that nothing declares as `any`, not as a record; names with an SObject suffix such as `__c` are still records.
  - Inline queries are typed correctly: `SELECT COUNT()` gives `Integer`, and aggregate queries give `List<AggregateResult>`.
  - Comparisons inside call arguments and loop variables outside braces resolve correctly.
  - Commented-out metadata and imports inside strings are no longer read as references.

  The TypeScript 7 overlay:

  - no longer loses a change made during an update;
  - no longer answers from a replaced session;
  - reads JSONC without altering strings;
  - keeps a file's index when the file cannot be read.

  The TypeScript plugin keeps file watchers and module resolution current, and reads only Jest's module functions as module references.

## 0.2.0

### Minor Changes

- 26e6db4: Generate TypeScript declarations from @AuraEnabled Apex methods, resolve @salesforce/apex/_ and c/_ LWC imports, and keep virtual typings in sync across the VS Code extension ↔ language server ↔ TS plugin pipeline.

## 0.1.1

### Patch Changes

- 4a148fa: Fix publishing to include compiled output

See [releases](https://github.com/tatzeroko/tatzeroko/releases).
