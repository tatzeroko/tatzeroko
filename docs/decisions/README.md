# Architecture decisions

Decisions 1 to 4 were what v0.3.0 implemented; for Apex, the engine of decision 1 is now the Rust engine of decisions 8 and 9. Decisions 5 and 6 are proposals that v0.3.0 does not implement. Decision 7 records an accepted future option; decision 8 sets up the Rust workspace; decision 9 makes Rust the direction for computation; decision 10 schedules which platforms CI verifies per change.
Measurements: Apple M5 Pro, macOS, Node 24, single runs unless noted.
Corpora: NPSP `f5072b4`, NebulaLogger `b792ac8`, apex-recipes `2b45b37`, fflib `69ad914`.

| # | Decision |
|---|---|
| [1](0001-core-index.md) | One editor-independent core, with Apex facts from a hand-written TypeScript extractor (since replaced by the Rust engine, [decision 9](0009-rust-first-engine.md)) |
| [2](0002-no-workspace-writes.md) | Nothing is written to the workspace; declarations live in memory |
| [3](0003-apex-language-server.md) | Salesforce's Apex server stays a separate experiment |
| [4](0004-resolution-and-references.md) | Resolve expressions and references across languages, and never guess |
| [5](0005-agents.md) | Semantic answers for coding agents, as a prototype only |
| [6](0006-shared-core.md) | One shared core, layered by folders, as a proposal |
| [7](0007-rust-core-option.md) | A shared Rust core with native and WebAssembly bindings, as an accepted future option |
| [8](0008-rust-workspace.md) | A maintained Rust workspace beside TypeScript core; for Apex, decision 9 has replaced the TypeScript engine |
| [9](0009-rust-first-engine.md) | A Rust-first computational engine with a thin TypeScript integration layer; amends 7 |
| [10](0010-ci-verification-scheduling.md) | CI verifies Linux and Windows per change; macOS and the platform VSIXs run by dispatch and at a release |
| [11](0011-typings-channel.md) | Editors without `configurePlugin` take typings from the server over a local socket |
