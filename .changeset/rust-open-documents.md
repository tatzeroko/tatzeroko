---
"@tatzeroko/language-server": minor
---

Experimental: with `tatzeroko.experimental.apexFactsBackend` set to `native` or `wasm`, open Apex editors are also kept parsed in the Rust build between edits, and their declarations come from it. On complete code, answers are unchanged. On code still being typed, the Rust parser recovers more of the file, so navigation, hover and completion elsewhere in it keep working. Declarations are generated again only when an edit changes what they show. **Tatzeroko: Show Status** shows how many open documents the build keeps parsed.
