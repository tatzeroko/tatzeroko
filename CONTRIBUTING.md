# Contributing to Tatzeroko

For installation and usage, start with the [product documentation](https://tatzeroko.dev/docs/).
Ask questions and discuss ideas in [Discussions](https://github.com/tatzeroko/tatzeroko/discussions).
Use [Issues](https://github.com/tatzeroko/tatzeroko/issues) for reproducible bugs and concrete implementation work.
For a bug, include the VS Code and extension versions, a minimal example, and the expected and actual results.
Remove credentials and private project data. Report vulnerabilities privately following the [security policy](.github/SECURITY.md).

## Development setup

From a clone of this repository, use Node.js 24 (as in CI) and pnpm 10.28.0 (pinned in `package.json`).

The language server reads Apex only through the Rust engine, so build it before the TypeScript packages.
It needs [rustup](https://rustup.rs/), which installs the toolchain, components and WebAssembly target
that [`rust-toolchain.toml`](rust-toolchain.toml) pins, and `wasm-bindgen-cli` at the version of
`wasm-bindgen` in [`Cargo.lock`](Cargo.lock). Cargo, and the tools `cargo install` adds, are in
`~/.cargo/bin`, which must be on your `PATH`. The rustup installer adds it; Homebrew's `rustup` does not.

```sh
rustup toolchain install
cargo install wasm-bindgen-cli --version 0.2.130 --locked
pnpm install --frozen-lockfile
pnpm -C packages/native build:rust
pnpm build
pnpm lint
pnpm typecheck
```

`build:rust` puts the Node-API addon for this machine and the WebAssembly module in
`packages/native/artifacts`. Rerun it after changing a crate: `pnpm build` does not build Rust.
Without it, `pnpm build` warns and the language server answers nothing about Apex.

Run `pnpm test` for the workspace unit tests outside the extension, or
`pnpm -C packages/language-server test` for just the server, and `cargo test --workspace`
for the Rust crates. See the [architecture](docs/architecture.md) and
[decisions](docs/decisions/README.md) for package boundaries and the
[Rust builds](docs/architecture.md#rust-builds) for packaging.

## Running the VS Code extension

Open the repository root in VS Code. In **Run and Debug**, choose **[release] VSCode Extension**.
Its **Build all** task runs `pnpm build` before the Extension Development Host opens; it copies
the Rust engine from `packages/native/artifacts`, so run `build:rust` first.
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
