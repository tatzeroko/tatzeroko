---
"@tatzeroko/language-server": minor
---

Read Apex with one engine, written in Rust. Navigation, references, hover, completion, signature help and the declarations of Apex imports come from it, natively where the extension has a build for the platform and as WebAssembly elsewhere; the npm package carries the WebAssembly build. Code still being typed keeps more of its answers: one unfinished statement no longer hides the members after it.

The TypeScript implementation is removed, and with it the value `typescript` of `tatzeroko.experimental.apexFactsBackend`, which now chooses between `native` (the default) and `wasm`. **Tatzeroko: Show Status** names the engine in use and says why another was passed over. If none can run, it says so, and Apex questions get no answer; components and metadata keep working.
