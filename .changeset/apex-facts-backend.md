---
"@tatzeroko/language-server": minor
"tatzeroko-vscode": minor
---

Experimental: `tatzeroko.experimental.apexFactsBackend` chooses which build reads declarations from Apex files when the workspace is indexed: `typescript` (the default and the reference), `native` (the Rust build for this platform, on up to four threads) or `wasm`. The builds give the same answers. If the chosen build cannot load or fails, Tatzeroko logs why, shows it in **Tatzeroko: Show Status**, and indexes with TypeScript. Open editors always use TypeScript.
