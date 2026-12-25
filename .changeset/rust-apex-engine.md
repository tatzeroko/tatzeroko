---
"@tatzeroko/language-server": minor
---

Read Apex with one engine, written in Rust. Navigation, references, hover, completion, signature help and the declarations of Apex imports come from it, natively where the extension has a build for the platform and as WebAssembly elsewhere; the npm package carries the WebAssembly build. Code still being typed keeps more of its answers: one unfinished statement no longer hides the members after it.

The experimental setting `tatzeroko.experimental.apexFactsBackend` chooses the build: `native` (the default) or `wasm`. **Tatzeroko: Show Status** names the engine in use and says why another was passed over. If none can run, it says so, and Apex questions get no answer; components and metadata keep working.
