# Tatzeroko Language Tools

Code intelligence for Salesforce projects in VS Code. Get types for Apex imports in Lightning web components, find where a
field or label is used, and navigate Apex. It reads the files in your workspace, so these need no org login or Java
runtime.

![Completing the members of an Apex method's result in a Lightning web component, then going from the import to the Apex method](https://raw.githubusercontent.com/tatzeroko/tatzeroko/main/docs/images/lwc-to-apex.gif)

*Typed members of the returned value, then **Go to Definition** (F12) on the import. Captured with 0.4.0 beside the
Salesforce Extension Pack 68.20.0, on a synthetic project.*

[Documentation](https://tatzeroko.dev/docs/) · [Getting started](https://tatzeroko.dev/docs/getting-started/) ·
[Source](https://github.com/tatzeroko/tatzeroko) · [Discussions](https://github.com/tatzeroko/tatzeroko/discussions)

## Install

In VS Code 1.100 or later, install [Tatzeroko Language Tools](https://marketplace.visualstudio.com/items?itemName=tatzeroko.tatzeroko-vscode)
or open Quick Open (`Ctrl+P` or `Cmd+P`) and run `ext install tatzeroko.tatzeroko-vscode`.

Open a folder containing a Salesforce project with `sfdx-project.json`. Run **Tatzeroko: Show Status**
from the Command Palette to confirm which projects were found.

## Typed Apex imports

`@salesforce/apex/…` imports get the parameter and return types of the `@AuraEnabled` method, including wrapper classes,
enums and records. Labels, schema fields, static resources, message channels and custom permissions are typed too.
Generated declarations stay in memory; nothing is written to your workspace.

A decorator cannot give a member its type, so annotate a wired property or function:

```js
/** @type {{ data?: Awaited<ReturnType<typeof search>>, error?: unknown }} */
@wire(search, { query: "$query" }) contacts;
```

With the `lwc` package's types, version 8 or later, an annotation that does not match is an error. The types
Salesforce's extension installs do not check it.

[Typed Apex imports](https://tatzeroko.dev/docs/guides/typed-apex-imports/) · [Every import type](https://tatzeroko.dev/docs/references/typed-imports/)

## Metadata references

**Find All References** lists where a custom field, custom label, Apex class or Apex method is used. A field search
reaches Apex, Lightning web components, Aura, Visualforce, flows, Lightning pages, layouts, list views, validation rules,
formulas, profiles and permission sets.

![The References view listing 11 files that use one custom field, among them Apex classes, a component script, a flow and a validation rule](https://raw.githubusercontent.com/tatzeroko/tatzeroko/main/docs/images/field-references.png)

*References to one custom field. The list is not complete: inline SOQL uses are not listed
([#321](https://github.com/tatzeroko/tatzeroko/issues/321)).*

[What each search finds, and what it misses](https://tatzeroko.dev/docs/guides/find-references/)

## Apex language intelligence

- **Explore:** outline, workspace symbols, type hierarchy and go to implementations.
- **Trace:** call hierarchy, with incoming and outgoing calls.
- **Write:** completion and signature help for declarations in your workspace.

![Call hierarchy showing the two paths into a pricing method, one from a scheduled job and one from a trigger](https://raw.githubusercontent.com/tatzeroko/tatzeroko/main/docs/images/call-hierarchy.png)

*Incoming calls to a pricing method, up to a trigger.*

[Apex code intelligence](https://tatzeroko.dev/docs/guides/apex-code-intelligence/)

Tatzeroko also navigates from component tags, inline SOQL, `$Label` expressions, controllers and flow actions, and
completes component tags and `@api` attributes in templates. Projects in one workspace stay separate, and declared package
dependencies are followed. See [all language tools](https://tatzeroko.dev/docs/language-tools/).

## Compatibility

- Desktop VS Code 1.100 or later. Browser-based VS Code and other editors are not supported.
- Runs beside the Salesforce Extension Pack and does not replace it. Both may answer the same request, so a result can
  appear twice. Apex completion, signature help and outline each have a setting that decides when Tatzeroko answers.
  [Beside Salesforce's extensions](https://tatzeroko.dev/docs/guides/alongside-salesforce/)
- Works with the TypeScript version bundled with VS Code and with a workspace version (5.9 and 6.0 are tested). The
  TypeScript 7 native preview is [experimental](https://github.com/tatzeroko/tatzeroko/blob/main/docs/native-typescript.md):
  its own type checking still treats Apex imports as `any`.
- The Apex engine runs as a native build where one matches your platform, and as WebAssembly elsewhere.
- Org schemas are experimental. Nothing contacts an org unless you run **Tatzeroko: Sync Org Schemas**.

[Commands and settings](https://tatzeroko.dev/docs/references/commands-and-settings/)

## Known limitations

Tatzeroko answers only when the files in your workspace decide the answer.

- **Inline SOQL:** field references are not listed. Standard fields need the describe files from **SFDX: Refresh SObject
  Definitions**. Some clauses and dynamic queries are not resolved.
- **Templates:** `{property}` expressions are left to Salesforce's LWC extension.
- **Apex:** no hover for classes and methods, which Salesforce's Apex extension provides, and no completion or signature
  help for platform members.
- **TypeScript 7 in VSCodium:** Open VSX does not list the TypeScript 7 extension (`TypeScriptTeam.native-preview`),
  so VSCodium cannot install it from its gallery, and Tatzeroko's TypeScript 7 mode is not tested there.

The [full list of limits](https://tatzeroko.dev/docs/references/limits/) covers ambiguous declarations, workspace changes, TypeScript 7 and more.

## Help and feedback

Ask questions or suggest ideas in [Discussions](https://github.com/tatzeroko/tatzeroko/discussions).
Report reproducible bugs in [Issues](https://github.com/tatzeroko/tatzeroko/issues).
