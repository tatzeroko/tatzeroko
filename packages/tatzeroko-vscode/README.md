# Tatzeroko Language Tools

Make Salesforce code easier to navigate in VS Code. Follow a Lightning web component's
Apex import to its method definition, see parameter and return types, and move between
Apex, LWC, metadata and project packages. Tatzeroko reads your workspace and keeps
generated declarations in memory.

[Website](https://tatzeroko.dev) · [Documentation](https://tatzeroko.dev/docs/) ·
[Getting started](https://tatzeroko.dev/docs/getting-started/) ·
[Source](https://github.com/tatzeroko/tatzeroko) · [Discussions](https://github.com/tatzeroko/tatzeroko/discussions)

## Install

In VS Code 1.100 or later, install [Tatzeroko Language Tools](https://marketplace.visualstudio.com/items?itemName=tatzeroko.tatzeroko-vscode)
or open Quick Open (`Ctrl+P` or `Cmd+P`) and run `ext install tatzeroko.tatzeroko-vscode`.

Open a folder containing a Salesforce project with `sfdx-project.json`. Run **Tatzeroko: Show Status**
from the Command Palette to confirm project discovery.

The extension supports desktop VS Code 1.100 or later. It is not published for browser-based VS Code.
The Salesforce Extension Pack is complementary: Tatzeroko does not replace it, and both extensions may
contribute results for the same language feature.

## What it does

**Typed imports in Lightning web components.** `@salesforce/apex/…` imports get the parameter and return types of the
`@AuraEnabled` method, including wrapper classes, enums and records. Labels, schema fields, static resources, message
channels and custom permissions get types too. Go to definition leads to the Apex method or the metadata file;
hover shows a label's text and a field's type.

**Navigation between languages.**

- From templates: component tags and `@api` attributes to the component's script.
- From Apex: labels (`Label.Name`) to their definition, and fields and objects in inline SOQL (`[SELECT … FROM …]`),
  including relationship paths, semi-joins and child-relationship subqueries.
  Hover there shows a label's text and a field's type.
- From Aura and Visualforce: `$Label` expressions, and `controller` and `extensions` attributes to their Apex classes.
- From flows: Apex actions to their classes.
- From custom metadata records: fields to their definitions.

**Completion and hover in templates.** Tags of the project's components, their `@api` attributes, and a hover that shows
the component's attributes or the `@api` declaration an attribute sets.

**Apex outline.** The Outline view, breadcrumbs and sticky scroll of an Apex class or trigger show its types, members
and enum values, with parameter types and annotations as written, for example `check (Integer, String) @IsTest`. A
trigger shows as an event on its object. The outline comes from the file's syntax only.

**Apex workspace symbols.** **Go to Symbol in Workspace** (Ctrl+T, Cmd+T on macOS) finds the Apex types and members of
every project by name, exact names first, then prefixes and word starts such as `NaPr` for `NavigationProbe`, at most
256, each with its namespace and enclosing types.

**Apex type hierarchy and implementations.** **Show Type Hierarchy** on an Apex type lists the types it extends or
implements and those that extend or implement it, one level at a time, across the projects that may see each other.
**Go to Implementations** on a class or interface lists the classes below it at any depth. On a method or property it
lists the declarations with a body that a call to it runs: the overrides and, for an interface method, the methods that
implement it. Static and private members have none. Only what the files decide is listed. For the type hierarchy, the
root's detail says what is left open, such as a supertype that may mean several types or none in the workspace, or
subtypes that may be missing.

**Apex call hierarchy.** **Show Call Hierarchy** on an Apex method, constructor or trigger, at its declaration or at a
call, lists what its code calls. A call's static target is a plain entry; a declaration the call may run instead,
below the receiver's type, is marked `possible: via` the target. Ambiguous calls and calls the files do not resolve are
not listed, and the root's detail counts them. Incoming calls list each caller once, marked `possible: via` when its
calls may dispatch to the method through a supertype's declaration. Ambiguous and incomplete calls are not listed: the
root's detail says when the files leave the method's overrides open, and when the search left calls out, an entry named
`Callers may be missing` among the callers says what.

**Several Salesforce projects in one workspace.** Every `sfdx-project.json` in the workspace is a project, with its own
namespace and package directories, and answers stay within it. A package that lists another package under
`dependencies` in its `sfdx-project.json` is followed into that package's project.

## With Salesforce's extensions

Tatzeroko runs next to the Salesforce Extension Pack.

- **Templates:** Tatzeroko always completes, describes and navigates component tags and `@api` attributes. Where
  Salesforce's LWC server answers too, VS Code shows both: a tag or attribute can appear twice in completion, and a
  hover can have two sections. Template expressions (`{property}`) and standard components are Salesforce's.
- **Apex:** Tatzeroko answers go to definition and references in every project, as Salesforce's Apex server leaves
  some references unanswered and reads only the first workspace folder's project. Where both lead to the same place,
  VS Code shows it once. Where they differ, both are listed: for `new Name(…)` Salesforce's server leads to the
  constructor and Tatzeroko to the class.

Salesforce's Apex server looks up class names from every file in the first workspace folder's project. From a nested
project it can therefore also lead to a same-named class of that project, next to Tatzeroko's answer. Tatzeroko cannot
remove answers another extension gives.

## TypeScript versions

Works with the TypeScript version bundled with VS Code and with a workspace version (5.9 and 6.0 are tested), through a
TypeScript server plugin.

**TypeScript 7 native preview (experimental).** The preview loads no plugins. Tatzeroko corrects its answers for the
modules it knows through the preview's middleware API: diagnostics, go to definition, hover and module-name completion.
TypeScript 7's own type checking still treats those imports as `any`. If a preview changes or drops that API, the
affected answers fall back to TypeScript's own and nothing else stops working. Which diagnostics are kept, added or
removed, and what the correction does not cover, is specified in
[docs/native-typescript.md](../../docs/native-typescript.md).

This needs a TypeScript 7 build with a compatible API, and it is tested on current VS Code versions. Older VS Code
versions may be offered an earlier preview without that API. Tatzeroko then answers navigation in scripts itself, and
**Tatzeroko: Show Status** reports "TypeScript 7 without its API".

## Commands and settings

See [commands and settings](https://tatzeroko.dev/docs/references/commands-and-settings/) and
[limits](https://tatzeroko.dev/docs/references/limits/) for the latest stable release.
On GitHub, the settings and limits below describe the source branch and can include work
that has not reached the Marketplace.

- **Tatzeroko: Show Status** lists the projects found, their namespaces and package directories, file counts and any
  problems in `sfdx-project.json`.
- Declared package dependencies are followed by default, with no setting.
- `tatzeroko.apex.signatureHelp` and `tatzeroko.apex.completion`: `auto` (default), `always` or `off`. `auto` answers
  where Salesforce's Apex extension does not, or wherever it is not installed and enabled. What it does not answer comes
  from a test suite that measures its pinned version; Tatzeroko never sees another extension's answers. If that
  extension is enabled but its server cannot start (no Java, say), choose `always`. Both take effect without a reload.
- `tatzeroko.apex.documentSymbols`: `auto` (default), `always` or `off`. `auto` gives the outline unless Salesforce's
  Apex extension is installed and enabled and its `salesforcedx-vscode-apex.advanced.capabilities.documentSymbols` is
  `enabled`. Salesforce applies a change of that setting only when its Apex server restarts, while Tatzeroko follows it
  at once, so until then there may be no outline or two. Choose **Restart Only** in Salesforce's prompt. If the prompt
  was dismissed, run **SFDX: Restart Apex Language Server**, or **Developer: Reload Window**. `always` keeps
  Tatzeroko's outline whatever Salesforce's state; `off` leaves Salesforce's alone. `auto` also yields when
  Salesforce's extension is installed and enabled but not running, for example without Java or in a folder without
  `sfdx-project.json`. There is no outline then; choose `always`.
- `tatzeroko.experimental.crossProjectApex` (off by default): let Apex use classes of other projects that the package
  does not declare as a dependency, in go to definition, references, completion and signature help, and in every type
  an expression goes through, such as a field's type or a supertype. Off, such a class is unknown to Apex. Visualforce,
  Aura and Flow metadata that names a class follows it either way. Reload the window after changing it.
- `tatzeroko.experimental.apexFactsBackend`: `native` (default) or `wasm`, the build of Tatzeroko's Rust engine that
  reads Apex. Both give the same answers. If the native build cannot load, Tatzeroko uses the WebAssembly build, which
  every VSIX includes. If neither loads, or the engine fails later, Apex has no answers until the workspace is scanned
  again; everything else keeps working. **Tatzeroko: Show Status** shows the build in use, the one asked for, and why any
  was passed over or failed. Reload the window after changing it.
- **Tatzeroko: Reload Org Schemas** sends the extension's org bindings and schema cache to the language server again.
  **Tatzeroko: Sync Org Schemas** runs it at the end of each run, and a change to `tatzeroko.experimental.orgBindings` does
  the same. It does not contact an org.
- Org schemas (experimental): `tatzeroko.experimental.orgBindings` binds a project folder to a Salesforce CLI alias, for
  example `{ ".": "dev" }`.
  - **Tatzeroko: Sync Org Schemas** asks the Salesforce CLI (`sf`) for each bound alias's session and describes the
    org's custom objects, plus the standard ones listed in `tatzeroko.experimental.orgSchemaObjects`. It only reads, can
    be cancelled, and runs in its own process.
  - The CLI keeps the credentials. Tatzeroko never stores them; it keeps the schema in its own storage, per org and user.
  - Fields appear as that user can see them. Local metadata always comes first.
  - An alias that later names another org or user is not followed until you confirm.
  - A failed or cancelled sync keeps the schema the project had.
  - Nothing contacts an org unless you run the command.

## Limits

Tatzeroko answers only when the files in your workspace decide the answer, and otherwise gives none. So:

- Standard fields and relationships in inline SOQL (`Account.AccountNumber`) are resolved from the describe files
  Salesforce's extension writes to `.sfdx/tools/sobjects` (**SFDX: Refresh SObject Definitions**) when the project has
  them, and otherwise not. Child relationships of standard objects (`Contacts` in a subquery), the standard object after
  `FROM`, `TYPEOF` clauses and dynamic queries in strings are not resolved.
- Template expressions (`{property}`): completion and go to definition come from Salesforce's LWC extension, in the
  project it reads; Tatzeroko does not provide them, nor types for them.
- Hover on Apex classes and methods is left to Salesforce's Apex extension. Signature help in Apex is Tatzeroko's, for
  methods and constructors declared in the workspace; platform methods (`String.valueOf`) get none.
- Apex completion (members after `.`, variables, members and types where an expression starts, types after `new`) is
  left to Salesforce's Apex extension in the project it reads, and is Tatzeroko's elsewhere (nested projects, other
  folders) or always with `tatzeroko.apex.completion` set to `always`. It lists workspace declarations the code can
  access, and SObject fields from metadata; members of platform types (`String`, `Exception`) are not listed.
- Completion in inline SOQL (objects after `FROM`, fields and relationship paths, child relationships in subqueries)
  and of field names in `new Account(` lists only what the project's metadata, or a describe file, declares: without
  describe files, a standard object offers only its custom fields. Salesforce's Apex extension reads only the first
  workspace folder's project, so in nested projects there is no type hover in Apex; go to definition works there.
- From a nested project, Salesforce's Apex server may also offer a same-named class of the first folder's project.
  Tatzeroko cannot remove another extension's answers.
- While a `}` is missing, the members after it are missing from the outline until the text is finished: the parser
  reads them into the unfinished one.
- When two declared dependencies both define a class of the same name, go to definition lists both, and members
  reached through that class are not resolved.
- Other editors than VS Code are not supported yet.

## Help and feedback

Ask questions or suggest ideas in [Discussions](https://github.com/tatzeroko/tatzeroko/discussions).
Report reproducible bugs in [Issues](https://github.com/tatzeroko/tatzeroko/issues).
