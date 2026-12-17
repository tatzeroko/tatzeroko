---
"@tatzeroko/language-server": minor
---

Experimental: with `tatzeroko.experimental.apexFactsBackend` set to `native`, a native build that is missing, that the platform refuses or that fails to start no longer sends indexing straight to TypeScript: the WebAssembly build is tried first, and TypeScript only if that cannot load either. With `wasm`, TypeScript still comes next. Only loading falls back; a build that fails after it loaded hands over to TypeScript, so one build's defect is never hidden behind another. **Tatzeroko: Show Status** shows the build in use, the one asked for, and why each build passed over did not load, without file paths. The default stays `typescript`.
