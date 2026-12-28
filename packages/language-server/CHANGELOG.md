# Changelog

## 0.5.1

### Patch Changes

- effa4b4: Add the `apexDeclarationHover` initialization option, for editors with no other Apex hover: it shows the written signature or type of a confirmed declaration, field, method or local variable. Off by default.
- effa4b4: `value` inside a property setter and a parameter name such as `required` in `@InvocableVariable(required=true)` no longer resolve to a field of the same name.
- 490a37c: Resolve simple LWC template loop bindings for definition, hover and references, including nested loops that reuse a name. Asked for with the `lwcTemplateNavigation` initialization option; off by default.
- 490a37c: Resolve a template expression such as `{heading}` or `onclick={handleSave}` to the member of the component's class, for definition, hover and the template's own references. Asked for with the `lwcTemplateNavigation` initialization option; off by default.
- 94a9729: Keep unrelated files and links intact when cleaning up standalone typings sockets. Decline relative or overly long socket directories.
- 94a9729: Add the `typingsNotification` initialization option. `false` stops the `tatzeroko/typings` notification, which an editor that does not read it may write to its log with every generated declaration.
- 94a9729: Serve standalone typings on Windows, over a named pipe on which the server and the plugin prove to each other that they were given the same secret. Pass `secret` (at least 32 random characters) in the `typingsChannel` initialization option and to `@tatzeroko/typescript-plugin/standalone`; without it the channel stays off on Windows. Unix sockets are unchanged.

## 0.5.0

### Minor Changes

- f27bd47: Editors that cannot call `configurePlugin` can receive Apex and metadata types.
  The server's `typingsChannel` initialization option serves them on a private
  local socket, and `@tatzeroko/typescript-plugin/standalone` reads them. VS Code
  does not use either.

### Patch Changes

- aafe5f5: Custom fields declared on `Activity` are now recognised through `Task` and `Event`: definitions, completion, `@salesforce/schema` types, and Find All References from Apex, layouts, permission sets and components.
- 23a81e5: `FROM` completion offers `Task` and `Event` when only `Activity` fields
  describe them, and no longer offers `Activity`, which cannot be queried.
- bd39a6f: Generated TypeScript types keep the value type of an Apex map whose key is
  itself generic, such as `Map<Map<Id, String>, Integer>`.
- 39d7d30: Outgoing calls leave out the words of a SOSL search and list the construction
  of a generic type, such as `new Map<Id, Account>()`, as unresolved.
- a660664: Find All References on a constructor now lists the `new` expressions and
  `this(…)` and `super(…)` calls that run it.
- a31d935: Find All References on a field now lists uses of its relationship name
  (`Case__r` for the lookup `Case__c`) and namespace-prefixed uses (`ns__Key__c`)
  in projects that depend on the field's.
- f57909a: Keep Apex questions usable when a Windows path contains an unpaired UTF-16 surrogate.
- 383c0b3: Component scripts and templates are read correctly around nested template
  literals, a regular expression after an `if`, `while` or `for` condition, and
  `<!--` inside an attribute value.
- cdc9f91: Finding the references of a method or constructor no longer reads the queries
  that spell its name, which made searches such as for `id` slower.
- fa3d1c2: References to an Apex method include Jest tests that name it with its
  namespace, `@salesforce/apex/ns.Class.method`.
- 498ccfb: A declaration with `=` and no value, as in `Integer x = ;`, is now a syntax
  error, so its type is no longer read as whole.
- 883bd15: A bare name in an inner class no longer resolves to an instance member of the
  outer class, which Apex refuses: navigation, hover, signature help and
  references leave it unresolved.
- 74761e2: Type hierarchy and implementations no longer confirm types in an Apex
  inheritance cycle: the edge that closes one is left out and the answer is
  incomplete.
- f27bd47: "Move to a new file" on a function that calls an imported Apex method no longer
  fails with "Expected symbol to be a module" on TypeScript 5.7 and later, and the new file imports the method
  by its `@salesforce/apex/…` name. "Go to Type Definition" on a label or schema
  module name leads to its metadata.
- 5c7795a: A name in an `extends` or `implements` clause resolves to the type, not to a
  property or field spelled like it.
- 735a0b6: Improve published package metadata and usage guidance for discovery and installation.
- fa83e34: Reading Lightning web component scripts no longer adds megabytes to the
  server's memory.
- 7280d3d: An unresolved interface no longer leaves Apex superclass questions undecided:
  protected members of unrelated classes are not offered to a class that
  `implements` a missing interface, and member implementations list only
  unresolved superclasses among the outside types.
- abbe5d2: Edits to Apex allocate less: unchanged method declarations are reused, and
  neither the declarations nor the open document are copied to be compared.
- 4e15072: In `auto`, leave Apex document symbols to Salesforce's `apex-language-server-extension` when the
  client reports it, so the outline is not listed twice.
- dd6f291: **Find All References** on a field now lists its uses in reports, report types and record type picklist values. A use whose object the file does not decide, such as through a relationship path, is uncertain.
- 5311d35: The package carries the licence texts of the Rust crates and standard library compiled into its
  WebAssembly build, in `artifacts/wasm/`.
- bf66771: A call that passes an inline query to a parameter taking one record, such as `one([SELECT Id FROM Account])`, now resolves to the method: it has a definition and is listed among the method's references.
- 703961e: **Find All References** on a field or object now lists its uses in inline SOQL in Apex. A field may also be qualified by the queried object, as in `SELECT Account.Name FROM Account`, for navigation too. A use after a relationship the workspace does not describe is listed too, though it may be another object's field of the same name.
- 383d994: Go to definition, hover and references work on a member read with `?.` in a SOQL bind, such as
  `:holder?.code`.
- 633f892: A SOQL query with a `TYPEOF` clause no longer hides the fields named outside
  the clause from Find All References and Go to definition.
- 77e6128: Find All References and Go to definition now read the objects and fields of an
  inline SOSL search's `RETURNING` clause.
- af80a7b: Add `tatzeroko/typedParameters`, so that with TypeScript 7 the VS Code extension no longer keeps a
  false "implicitly has an 'any' type" error on a callback parameter that Apex imports give a type.
- c0dec1f: With TypeScript 7, also drop false implicit `any` errors on destructured and rest callback parameters
  that Apex imports type, and keep the legitimate one for a parameter such as `x = []`, which read as
  typed.

## 0.4.0

### Minor Changes

- b73f5ad: Answer call hierarchy for Apex, outgoing and incoming calls. **Show Call Hierarchy** on a method, constructor or trigger, at its declaration or at a call, lists what its code calls across the projects that may see each other. A call's static target is a plain entry, and a declaration the call may run instead, below the receiver's type, is marked `possible: via` that target. Ambiguous calls, calls to unfinished methods and unresolved calls are not listed; the prepared item's detail counts them and says when calls may be missing. Incoming calls list each caller once: a caller whose calls may dispatch to the method through a supertype's declaration is marked `possible: via` it, and ambiguous and incomplete calls are left out and logged. Each call is routed as a reference is, and a possible call as the dispatch edge outgoing calls show. The prepared item's detail says `callers may be missing` when the files leave the method's overrides open, and when the search left calls out, an entry named `Callers may be missing` among the callers says what. A cancelled incoming search stops at the next file. Salesforce's Apex server offers no call hierarchy, so there is no setting; it is declared for Apex files only, so TypeScript keeps its own in scripts.
- e880512: Complete Apex: members after `.` (inherited and accessible ones, statics on a type, SObject fields from metadata), variables, members and types where an expression starts, and types after `new`. Under `auto` it answers where Salesforce's Apex extension does not: nested projects, other workspace folders, or without that extension.
- 747d9fb: Add document symbols in Apex: the outline of a class or trigger, with its types, members, one symbol per field declarator and enum values, from the file's syntax only. A method's detail is its parameter types and annotations as written; a trigger is an event on its object. The server registers them for `.cls` and `.trigger` files once the workspace is first indexed. The extension's setting `tatzeroko.apex.documentSymbols` (`auto`, `always`, `off`) leaves the outline to Salesforce's Apex extension in `auto` when that extension's `advanced.capabilities.documentSymbols` is `enabled`.
- 9a92997: Go to Implementations on an Apex method or property lists the declarations with a body that a call to it runs: its overrides and, for an interface method, the methods that implement it. Only members the files decide are listed.
- 947e0b7: Add signature help in Apex for methods and constructors declared in the workspace, with the overload and parameter at the cursor. Platform methods get none. The extension's settings `tatzeroko.apex.signatureHelp` and `tatzeroko.apex.completion` (`auto`, `always`, `off`) choose where Tatzeroko answers beside Salesforce's Apex extension.
- 765a786: Complete inline SOQL in Apex: objects after `FROM`, fields and relationship paths, child relationships in subqueries, from the project's metadata and describe files. Also complete field names in `new Account(`, and variables in a bind where Salesforce's Apex extension does not.
- 591b36c: Answer type hierarchy and go to implementation in Apex. **Show Type Hierarchy** on a type lists the types it directly extends or implements and those that directly extend or implement it, across the projects that may see each other; **Go to Implementations** on a class or interface lists the classes below it at any depth. Only types the files decide are listed, and the prepared type's detail says what is left open: supertypes that may mean several types or resolve to none in the workspace, a supertype list cut off, subtypes that may be missing, and a global type of a namespaced package that subscribers may extend. Salesforce's Apex server offers neither feature, so there is no setting; both are declared for Apex files only, so other languages keep their own.
- fc000d6: Answer workspace symbols in Apex: **Go to Symbol in Workspace** lists the types and members of every project whose name matches, best first and at most 256, each with its namespace and enclosing types. A symbol's range is read when it is chosen, from the text the engine indexed, so no file is read while the query is typed. Salesforce's Apex server offers no workspace symbols, so there is no setting.
- 2628a07: Go to definition on a field only the org schema snapshot has now opens a read-only `tatzeroko-org:` document of that
  object, from the snapshot generation that gave the answer, instead of the cache's data file. It still opens after a
  later sync replaces and prunes that generation.
- db584c5: Experimental: bind a Salesforce project to an org with `tatzeroko.experimental.orgBindings` (folder to Salesforce CLI alias), and run **Tatzeroko: Sync Org Schemas** to describe that org's objects into Tatzeroko's own cache. The sync runs in a separate process (`tatzeroko-org-sync`), uses the Salesforce CLI's session for the alias without storing credentials, only reads, and can be cancelled; a failed or cancelled sync keeps the snapshot in use. Snapshots are kept per org and user; an alias that later names another org or user is not followed until confirmed. The status shows each binding, when its snapshot was captured, and why it has none.
- feda2d6: Read Apex with one engine, written in Rust. Navigation, references, hover, completion, signature help and the declarations of Apex imports come from it, natively where the extension has a build for the platform and as WebAssembly elsewhere; the npm package carries the WebAssembly build. Code still being typed keeps more of its answers: one unfinished statement no longer hides the members after it.

  The experimental setting `tatzeroko.experimental.apexFactsBackend` chooses the build: `native` (the default) or `wasm`. **Tatzeroko: Show Status** names the engine in use and says why another was passed over. If none can run, it says so, and Apex questions get no answer; components and metadata keep working.

### Patch Changes

- 92468af: Stop reading `private set;` and `public get;` in a property as local variables.
- feda2d6: Give Apex answers in the same order whatever was edited before. Classes of the same name, subclasses and implementations, and the types completion offers came back in an order that depended on which files had been changed and in what order; they now come in the order of a fresh scan.
- feda2d6: Free the native Apex engine's open documents as soon as the server stops or replaces its document store, rather than whenever JavaScript collects the store.
- 12a63f5: Keep every step of an Apex expression within the project boundary. A chain such as `Holder.inst.` through a class of a project the file neither is in nor declares completed, gave signatures for, and navigated to members of a same-named type of the file's own project. Types of such projects, including supertypes and field types, now resolve only when `tatzeroko.experimental.crossProjectApex` is on.
- 9d19f7b: Treat an unfinished Apex `extends` or `implements` list, such as `implements Runner, {`, as open while it is typed: a supertype may still follow. Completion in a class whose `extends` clause is unfinished offers protected members of other classes, since the superclass still to be typed may declare them; an unfinished `implements` list does not, since an interface never makes the class a subclass. While a list is unfinished, an argument of the class's type no longer rules out an overload whose parameter type the class may still extend or implement, so go to definition and signature help may list more candidates. A call whose only candidate is a method with an unfinished parameter list is still listed in references and still navigates.
- 273e7b0: Show one place for a component attribute beside Salesforce's LWC extension.

  Go to definition on an attribute that sets an `@api` member now answers with a `LocationLink` whose target range is the member's whole declaration, decorator included, and whose target selection range is the member's name. Both extensions then answer with the same place, which VS Code shows once, instead of listing the member twice because their ranges differed. Without Salesforce's extension the declaration opens with the name selected, and hovers, peek and the TypeScript 7 path are unchanged ([#118](https://github.com/tatzeroko/tatzeroko/issues/118)).

- e2085a4: Re-parse only the edited block when it has syntax errors, as code being typed does, instead of the whole file; an edit in a large file takes a fraction of the time.
- ed6f478: Answer go to definition, hover and references in Apex faster again.

  Where nothing was found at the cursor, the custom label at it was still looked for by reading every token of the file; now only the tokens around the cursor are read. Finding references lexes the asked file once instead of twice. The answers are unchanged.

- 9eb1766: Answer hover, go to definition and other Apex questions about an open document faster.

  Each question scanned the document's whole text for a `select` word and walked its whole syntax tree for queries, and where no name answered it read every token for a custom label. Now only the tokens around the cursor are read. The answers are unchanged.

- c27d22b: Find child relationships whose lookup is declared in a dependency of the same namespace, so subqueries such as `(SELECT Qty__c FROM Items__r)` navigate when the lookup lives in a package the project depends on.
- 6440f2e: Answer a child relationship, such as `Children__r`, exactly when the lookup it comes from is answered. When package directories in reach declared that lookup differently, the field was left unanswered but the relationship still navigated through one of the declarations; it now gives no answer either. When they declared it identically, the field was answered but the relationship was not; it now is, from the same file as the field.
- f41e49c: Keep Apex completion and signature help within the asking project and the packages it declares, as definitions and references are. A file in a project without a dependency on another is offered none of that project's classes' members and signatures. `tatzeroko.experimental.crossProjectApex` still opens all projects.
- 14ff239: Resolve Apex names faster: the local scan lowercases a declaration's first word once.
- 84a25e4: Answer Apex method and named metadata hovers from the declarations core records while generating them, instead of parsing the generated text. A label whose text spans lines keeps its documentation.
- 52c6bd4: Start sooner in projects with many generated SObject classes (`.sfdx/tools/sobjects`). The classes in each batch of files the server loads are now read together, in one call to the Apex engine and on its threads in the native build, instead of one call each with every declaration of the class. Reading files from disk still sets the pace of the start. Answers are unchanged.
- 8e866c5: Keep an edit made to an open file while the workspace is being read.

  An edit to an open flow, layout or other metadata file, made while the first scan or a rescan after a change to `sfdx-project.json` was reading such files, was replaced in the index by the text read before the edit. References into that file then pointed at the old positions until it was edited again. The editor's text now wins over what was read, also when a file changed on disk is read again while it is opened or edited.

- feda2d6: Keep the language server running when the Apex engine hits a defect. A panic in the native or WebAssembly engine fails the request and leaves components and metadata working. Apex questions get no answer, the log and **Tatzeroko: Show Status** say why, and a rescan starts a new engine and document store, as after any other engine failure.
- d6f4914: Show signature help and member completion inside field initializers, such as `static final Service S = Service.make(`.
- 694884a: Apex completion offers names in field initializers (`static final Integer LIMIT = |`), static ones only in a static field.
- 9ecc3a6: Leave out of the index files opened from outside the workspace's folders.

  Opening an Apex or component file from outside every workspace folder, such as an older copy of a class from another checkout opened to compare, added it to the index, and closing it kept it there. A class it duplicated became ambiguous, so go to definition and references on it and its members gave nothing until the window was reloaded, mainly in folders without `sfdx-project.json`. Such files are now ignored, whether opened, edited, changed on disk or closed.

- acab9eb: Keep completing members of nested Apex types when an unfinished method body
  would otherwise swallow their declarations.
- 7460f5d: After an edit, index an open document from the facts its store already read, instead of reading them from the file again; an edit in a large file is indexed in about a third of the time.
- a76a387: Find all references on an Apex interface method also lists the calls of a superclass method that a class below the interface inherits to implement it. For example, the calls of `fflib_SObjects.getRecords`, which `fflib_SObjectDomain` inherits to implement `fflib_ISObjectDomain.getRecords`.
- 350a924: Go to a field read directly on an inline SOQL query, `[SELECT … FROM Account LIMIT 1].Name`, as on one record of the queried object; the query itself keeps the type `List<Account>`.
- 637174b: Judge an inner Apex type by the types that enclose it too: a `global` inner type of a non-`global` outer type no longer crosses namespaces, and an inner type is `@NamespaceAccessible` only when its outer types are as well.
- b6993da: Find local variables faster: the local scan reads a word only once its tokens look like a declaration.
- 810eae6: Stop reading field names in inline SOQL as local variables, and type locals of type `Case`.

  In `[SELECT Id, (SELECT AccountId FROM Contacts) FROM Account WHERE Id = :accountId]`, the bind `:accountId` now goes to the parameter, not to `AccountId` inside the subquery. Names in queries no longer resolve to variables named after them, such as `IN` in `(Payment__c IN :ids …)`. A local or loop variable declared as `Case` is now typed, so its fields resolve.

- fc518af: Read `isExposed` from an LWC bundle's `.js-meta.xml` and offer a component of another namespace only when it is exposed. Same-namespace use is unchanged; a missing or unreadable `.js-meta.xml` exposes nothing.
- 4921a5c: Apex members the compiler would not let the code reach are no longer offered: private members of other classes, protected members outside subclasses, and members of another namespace that are not global. Go to definition, hover, references and overload choice now agree with the compiler.
- ee92535: Find child relationships declared in a dependency of another namespace, so a managed subquery such as `(SELECT ns__Label__c FROM ns__Gadgets__r)` navigates and completes from code that writes the namespace prefix.
- a4fd4b3: Select exactly a namespaced custom field's name when going to its definition.

  From code outside the field's namespace, go to definition on `ns__Score__c` opened the field's file with a selection that ran past `Score__c` into the text after it, as many characters as the `ns__` prefix has. The selection now covers the name as the file writes it.

- 2eb2344: Close a TypeScript 7 session whose server refused to release a snapshot, once the request that saw the refusal has answered. The client frees the snapshot either way, but the server keeps its own copy until the session stops, so a server that kept refusing releases retained one snapshot per request for the life of the session. The refusal is logged once per session, and a failed release still answers from the newer snapshot without counting as a request failure.
- 3b7eca3: Release a replaced TypeScript 7 session's snapshot when the overlay abandons the session, instead of leaving it to `api.close()`. That close is not awaited and its failures are ignored, so a close that is slow or never settles kept each replaced session's snapshot, with its project, symbol and type registries, alive for the rest of the process. The overlay now holds at most the current session's snapshot, and the released one is freed even when the server stops answering.
- 7c8e467: Apex signature help marks the overload that the arguments written so far fit, also while the call is still open, and a cast argument such as `(Contact) null` now decides between overloads; go to definition and find references choose the overload the same way.
- 7939bad: List each package dependency in the status with the version it pins and the workspace source standing in for it. Local source is never reported as the pinned release, so compatibility stays unknown.
- 2a2eef4: Link the npm packages to the official documentation and their source directories, and explain how the VS Code extension includes both packages.
- 2dd825a: Resolve child-relationship subqueries that name their parent, such as `(SELECT Quantity__c FROM Invoice__c.Lines__r)`.

  Fields in such a subquery are now looked up on the relationship's child object, not on the parent. Go to definition reaches the child's fields, the relationship and the parent object. Standard relationships such as `Account.Contacts` still give no answer, as before. Contributed by @juanjopolo25 in #155.

- 215f982: Link a quick action's fields to the object it creates or logs, which `<targetObject>` names, instead of the object in its file name. The fields of `Account.New_Affiliation`, which creates an Affiliation, were linked as certain to Account, so find references on the Affiliation's fields missed the action. Global actions with a target object now link their fields to it. Update actions, which name no target, are unchanged.
- 02e9cb1: Read only the member around the cursor for Apex signature help and completion, rather than every body in the file.
- b4c4cdc: Define and hover a child relationship read on a record, such as `invoice.Lines__r`, as the lookup another object declares, and type it as a list of the child object. No answer when two lookups name the relationship.
- 0bbfdbc: Find references sooner in large projects: the files that may hold uses are read from disk together, up to 8 ahead of the one being searched, rather than one after another. Answers are unchanged, and files changed on disk but not yet indexed are still left out and indexed again, as before.
- 996427f: A cancelled **Find All References** in Apex now stops within about 10 ms instead of searching the whole workspace first, and the server answers the cancellation.
- c845f1b: Keep find references to one revision of each file while files change during the search.

  Each location is now converted to a line and column in the text it was found in, not in a newer one read afterwards. A file edited in the editor during the search makes the search run once more, and if it is edited again, its locations are left out rather than misplaced. If the document asked about changes, the server answers `ContentModified`; if the client cancels, `RequestCancelled`.

- d7acb34: List a lookup's relationship once in Apex completion when a `.sfdx` describe also declares it.
- f5eebb4: Free a rescan's Apex engine when it fails while the rescan loads; its memory was held until the server stopped. Keep the store of parsed open documents when that engine fails, or when a replaced engine fails in a reference search that started before the rescan, unless the failure reached the store; open documents were read whole until their next change. A document changed while no engine answers is forgotten by the store, so that a later engine never applies a change to older text. A failure in such a search no longer reports Apex as failed while the current engine answers.
- 34cd5b0: Keep an org schema snapshot that arrives while the workspace is scanned. A snapshot set, replaced or cleared while the server started or rescanned was lost until the next rescan: completion and hovers on that project's SObjects answered without it, or with the cleared one.
- 9ce1bd4: Go to definition on a field name in `new Account(Name = value)` now leads to the field, and never to a variable of the same name.
- 46bf2f1: Give no answer for an SObject field that package directories in reach declare differently, such as a lookup in one and a checkbox in another, instead of the declaration of whichever file was read last; the answer could change on a save that changed nothing. Declarations that differ only in letter case still agree, and a describe file no longer fills in such a field. Contributed by @jay23606 in #259.
- 1c95322: Give an SObject a separate shape for each resolution context in generated
  `@salesforce/apex` declarations, so a method imported from a dependency types
  the object with the fields that project sees instead of the first project's.
- b5710b0: Go to definition and hover on the object after `FROM` in inline SOQL when only a describe file declares it, opening that describe file's class name, as its fields already do.
- 7588844: Read inline SOQL from tokens for go to definition and hovers, so that comments and nested parentheses no longer hide a query's object.

  A comment inside a query, such as `/* it's */`, no longer hides its fields; and a subquery whose WHERE nests parentheses no longer hides the outer query's object. A bind that continues on the next line (`:records\n.Id`) is now read as Apex throughout. In a subquery that names its parent (`FROM Invoice__c.Lines__r`), a parent other than the outer query's object now gives no answer instead of a guess.

- 11a6927: Stop reading a bare name in inline SOQL, such as a field in `WHERE Name = :name`, as an Apex variable, member or class of the same name, which find all references could list.
- 958bbc4: Type an inline query whose aggregate is wrapped in another function, such as `[SELECT FORMAT(MIN(CloseDate)) d FROM Opportunity]`, as `List<AggregateResult>` rather than a list of rows.

  Query types now come from the same SOQL reader as go to definition and hovers. A top-level query whose FROM is dotted or ends in a dot is no longer typed as a list of its first name.

- 3d3f40f: End a generated declaration's mapped range at the name in its source file. A generated spelling can differ in length from the authored one (`Greeting` becomes `label$c$$Greeting`, and `Parent__c` becomes `Parent__r`), and the end segment and the length passed to the client came from the generated text, so go to definition selected past the name.
- d932fb9: Leave out of find references an Apex file that changed on disk before the change was indexed, rather than reading its new text against its old declarations. A declaration could come back as a use of another at an offset that no longer held it, for example right after `git checkout` or an edit outside the editor. Such a file is indexed again at once, so the next search finds its uses.
- 5c4ccfc: In generated declarations, type a standard object such as `Account` as a record when the project has no metadata or describe file for it, from a fixed list of standard object API names, and keep a name that is no object `any`.
- 56f070c: Start answering sooner when a workspace opens: files are now read while the previous batch is indexed, instead of in turn.

  The answers and memory are unchanged. A workspace closed while it is still loading no longer indexes a batch read after the close.

- 250436a: Go to a static field rather than an inner class of the same name in expressions such as `Service.lastCallData.value`.
- 22fbadb: Honour `calculateTransitiveDependencies` in `sfdx-project.json`. A package directory that sets it lists only its direct dependencies; Apex in the packages those depend on is now navigable, found by references and typed in declarations. Without the setting, nothing changes.
- b829b52: Stop reading the events of a trigger, as `before insert`, as local variables.
- f815cab: Resolve names in projects with triggers faster.
- feda2d6: TypeScript 7 mode works with TypeScript 7.1, which version 1.1 of the TypeScript 7 extension bundles. Before, the extension's typed answers stopped after three failed starts.
- 0e1f148: Treat a namespace spelt with different letter case in two projects as one namespace when generating `@salesforce/apex` declarations, as the org does.
- 616f270: Stop naming a field's object from the nesting of a layout, quick action, other object metadata or flow whose tags do not balance, as after a bad merge. With `</relatedLists>` missing, a layout's own fields were linked as certain to the related list's child object, so go to definition and find references sent them to the wrong field. In such a file a field's object is now left open and its link is uncertain. The same holds for a related list or flow record into which a bad merge joined two, naming two different lists or objects. Links whose name is written in full, such as an Apex class or `Child__c.Lookup__c`, are unchanged, and so are well-formed files and other object metadata without related lists.
- 883d37c: An inline SOQL query still being typed, its `]` not yet written, now ends where Apex resumes: before the next member declaration (`@IsTest static void …`, `public void …`, a nested class) or the next statement (`if (`, `return`, `insert`, a local declaration), as the Rust parser ends it. Before, it ran on to the next `;`, `{` or `}`, so the next method's annotations, modifiers, name and parameters counted as part of the query, and go to definition and hover answered nothing there. Names a query shares with Apex, such as `:new Set<Id>{…}`, `:this.id`, `null` and `FOR UPDATE`, are still read as part of it.
- bc00bad: Treat a method whose parameter list is unfinished as having unknown parameters. While `void m(Integer a,` was being typed, its parameters so far were taken as its signature: a call could be resolved to another overload, or to none, because of them, and an `@AuraEnabled` method's generated typings rejected parameters the finished method may take. Such a method now never decides an overload or an override, find references says its results may be incomplete, signature help and completion show its parameters followed by `…`, and its `@salesforce/apex` module accepts any parameters.
- 44715be: Follow a folder moved back when the editor reports only its arrival.

  VS Code on Linux has reported a component folder moved back to where it came from only as created there, never as deleted from where it had been. The component then stood at both places, and as Tatzeroko does not choose between duplicates, navigation and types for it were missing until the window was reloaded. When a folder arrives, files elsewhere with the same names are now checked on disk, and those that no longer exist are forgotten. Files that still exist, or are open in the editor, are kept.

- 256b02d: Go to a field whose metadata gives no type, as retrieved standard fields often have none, from `contact.Title` and `new Contact(Title = …)`, as from SOQL.
- 3bf28a3: Uses less memory in the WebAssembly build: Apex questions are read by small functions, so V8 no longer needs a large amount of compiler memory to optimize one of them.
- 3de4e49: Type what `@wire` delivers from an Apex method. With the decorator types of `lwc` 8 and later, a wired Apex property or handler whose type is not `{ data?, error? }` of the method's result is now an error, where any type was accepted before; calling the method directly still returns its result. The LWC typings that Salesforce's extension installs accept any wired type, so nothing changes with them. Contributed by @juanjopolo25 in #246.
- 32cae2c: Stop linking a workflow's cross-object field update to the wrong field. In a field update with a `<targetObject>`, the updated field belongs to the parent record that relationship refers to, but it was linked as certain to the workflow's own object, and the relationship field itself was linked as an object. The relationship field is now linked as a field of the workflow's object, and the updated field's object is left open, as the file does not name the parent. Field updates without a `<targetObject>` are unchanged.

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
