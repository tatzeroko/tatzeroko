# Contributing to Tatzeroko

For installation and usage, start with the [product documentation](https://tatzeroko.dev/docs/).
Ask questions and discuss ideas in [Discussions](https://github.com/tatzeroko/tatzeroko/discussions).
Use [Issues](https://github.com/tatzeroko/tatzeroko/issues) for reproducible bugs and concrete implementation work.
For a bug, include the VS Code and extension versions, a minimal example, and the expected and actual results.
Remove credentials and private project data. Report vulnerabilities privately following the [security policy](.github/SECURITY.md).

## Development setup

From a clone of this repository, use Node.js 24 (as in CI) and pnpm 10.28.0 (pinned in `package.json`).

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm lint
pnpm typecheck
```

Run `pnpm test` for the workspace unit tests outside the extension, or
`pnpm -C packages/language-server test` for just the server.
See the [architecture](docs/architecture.md) and [decisions](docs/decisions/README.md)
for package boundaries and the [Rust build requirements](docs/architecture.md#rust-builds-experimental).

## Running the VS Code extension

Open the repository root in VS Code. In **Run and Debug**, choose **[release] VSCode Extension**.
Its **Build all** task runs before the Extension Development Host opens.
Open a Salesforce project in that window and run **Tatzeroko: Show Status**.

The extension loads the TypeScript plugin automatically. After plugin changes,
rebuild and reload the Extension Development Host. Use **TypeScript: Open TS Server log**
to investigate plugin loading.

For packaged extension checks, follow the [isolated manual testing instructions](docs/manual-testing.md).
Keep test extensions and settings out of your normal VS Code profile.

## Release notes

Include a [Changeset](.changeset/README.md) for changes to published npm packages.
The extension is versioned separately from a Git tag. See the
[release process](docs/releasing.md) for the extension changelog and packaging steps.
