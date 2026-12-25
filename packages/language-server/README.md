# @tatzeroko/language-server

Tatzeroko's language server indexes Salesforce projects, resolves references between Apex,
Lightning web components and metadata, and generates declarations for the TypeScript plugin.

For VS Code, [install Tatzeroko Language Tools](https://tatzeroko.dev/docs/getting-started/).
The extension includes the server and its WebAssembly fallback; you do not need to install this
package separately for editor support.

## Package use

This package exposes the server entry points used by the extension and the
`tatzeroko-language-server` and `tatzeroko-org-sync` commands. It requires Node.js 18 or later.
The supported project model and request behaviour are documented in the
[language-tools guide](https://tatzeroko.dev/docs/language-tools/).

[Language tools](https://tatzeroko.dev/docs/language-tools/) ·
[Architecture](https://github.com/tatzeroko/tatzeroko/blob/main/docs/architecture.md) ·
[Source](https://github.com/tatzeroko/tatzeroko/tree/main/packages/language-server) ·
[Issues](https://github.com/tatzeroko/tatzeroko/issues)
