# Tatzeroko

Tatzeroko builds open-source developer tools for Salesforce. Its VS Code extension,
**Tatzeroko Language Tools**, lets you follow an Apex import from a Lightning web
component to the method definition and see its parameter and return types in your editor.

[Website](https://tatzeroko.dev) · [Documentation](https://tatzeroko.dev/docs/) ·
[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=tatzeroko.tatzeroko-vscode)

## Get started

In VS Code 1.100 or later, open Quick Open (`Ctrl+P` or `Cmd+P`), paste the following command and press Enter.

```text
ext install tatzeroko.tatzeroko-vscode
```

Open a folder containing a Salesforce project with `sfdx-project.json`. Run **Tatzeroko: Show Status**
from the Command Palette to check which projects and package directories the extension found.
The extension includes the language server and TypeScript plugin.

[Getting started](https://tatzeroko.dev/docs/getting-started/) · [Commands and settings](https://tatzeroko.dev/docs/references/commands-and-settings/)

## What you can do

- **Check LWC imports.** Get types for `@AuraEnabled` methods, labels, schema fields, static resources,
  message channels and custom permissions. Generated declarations stay in memory.
- **Follow references across files.** Jump from a template tag to its component, a flow action to its Apex
  class, or an inline SOQL field to its metadata. Navigate labels in Aura and Visualforce.
- **Read Apex with a Rust engine.** One engine answers Apex questions, as a native build where the extension has
  one for your platform and as WebAssembly elsewhere.
- **Navigate Apex.** Document symbols for the outline, workspace symbols, type hierarchy, go to implementation
  (types, methods and properties) and call hierarchy (incoming and outgoing calls).
- **Work across projects.** Keep each project's namespace and package directories separate and
  follow declared package dependencies.

Tatzeroko runs alongside the Salesforce Extension Pack. Salesforce provides template expression
support and Apex type hovers. Both extensions can offer results for the same component tag.

[Language tools](https://tatzeroko.dev/docs/language-tools/) ·
[Beside Salesforce's extensions](https://tatzeroko.dev/docs/guides/alongside-salesforce/) ·
[Limits](https://tatzeroko.dev/docs/references/limits/)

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
