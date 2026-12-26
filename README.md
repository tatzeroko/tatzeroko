# Tatzeroko

Tatzeroko builds open-source developer tools for Salesforce. **Tatzeroko Language Tools**
is a VS Code extension with typed Apex imports in Lightning web components, metadata references
and Apex code intelligence, read from your project's files.

![Completing the members of an Apex method's result in a Lightning web component, then going from the import to the Apex method](docs/images/lwc-to-apex.gif)

[Website](https://tatzeroko.dev) · [Documentation](https://tatzeroko.dev/docs/) ·
[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=tatzeroko.tatzeroko-vscode)

## Get started

In VS Code 1.100 or later, open Quick Open (`Ctrl+P` or `Cmd+P`), paste the following command and press Enter.

```text
ext install tatzeroko.tatzeroko-vscode
```

Open a folder containing a Salesforce project with `sfdx-project.json`. Run **Tatzeroko: Show Status**
from the Command Palette to confirm which projects and package directories the extension found.
The extension includes the language server and TypeScript plugin, so there are no extra Tatzeroko
packages to install for VS Code.

[Getting started](https://tatzeroko.dev/docs/getting-started/) · [Commands and settings](https://tatzeroko.dev/docs/references/commands-and-settings/)

## What you can do

- **Type LWC imports.** `@AuraEnabled` methods, labels, schema fields and other `@salesforce/…` imports get
  types. Generated declarations stay in memory.
- **Find where metadata is used.** **Find All References** on a custom field, label, class or method covers
  Apex, components and metadata such as flows, layouts and permission sets.
- **Understand Apex.** Outline, workspace symbols, type and call hierarchy, implementations, completion and
  signature help, from an engine written in Rust.
- **Work across projects.** Projects in one workspace stay separate, and declared package dependencies are
  followed.

![The References view listing 11 files that use one custom field](docs/images/field-references.png)

References to a custom field. Inline SOQL uses are [not listed](https://github.com/tatzeroko/tatzeroko/issues/321).

![Call hierarchy showing paths into a pricing method from a scheduled job and a trigger](docs/images/call-hierarchy.png)

Images captured with 0.4.0 beside the Salesforce Extension Pack 68.20.0, on a synthetic project.

Tatzeroko is designed to complement the Salesforce Extension Pack, which continues to provide template
expression support and Apex type hovers. Both extensions may contribute results for the same feature.

[Language tools](https://tatzeroko.dev/docs/language-tools/) ·
[Beside Salesforce's extensions](https://tatzeroko.dev/docs/guides/alongside-salesforce/) ·
[Known limits](https://tatzeroko.dev/docs/references/limits/)

## Compatibility and trust

- VS Code 1.100 or later on desktop; the extension is not published for the browser.
- The native Apex engine is selected when a matching build is available; the included WebAssembly
  build is the fallback. **Tatzeroko: Show Status** reports which build is active.
- Generated declarations stay in memory. Tatzeroko does not write declarations into your workspace.
- Review the [security policy](.github/SECURITY.md) for private vulnerability reporting.

## Inside the repository

The website documents the latest stable release. This branch may include changes still under development.

| Component | Role |
| --- | --- |
| [VS Code extension](packages/tatzeroko-vscode/) | Starts the server and connects it to the TypeScript plugin. |
| [Language server](packages/language-server/) | Provides navigation, hover and completion over the Language Server Protocol. |
| [TypeScript plugin](packages/typescript-plugin/) | Serves declarations to the TypeScript language service. |
| [Core](packages/core/) | Models projects, Apex, SOQL and metadata. Private and bundled into the server. |
| [Native](packages/native/) | Private TypeScript interface to the [Rust crates](crates/) through Node-API and WebAssembly. |

[Architecture](docs/architecture.md) · [Release process](docs/releasing.md) ·
[Releases](https://github.com/tatzeroko/tatzeroko/releases)

## Community

Use [Discussions](https://github.com/tatzeroko/tatzeroko/discussions) for questions, ideas and feedback.
Use [Issues](https://github.com/tatzeroko/tatzeroko/issues) for reproducible bugs and specific implementation work.
See [Contributing](CONTRIBUTING.md), the [Code of Conduct](CODE_OF_CONDUCT.md) and the
[security policy](.github/SECURITY.md).

Licensed under [Apache-2.0](LICENSE).
