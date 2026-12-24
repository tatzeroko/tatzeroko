---
"@tatzeroko/language-server": patch
---

Keep the language server running when the Apex engine hits a defect. A panic in the native or WebAssembly engine fails the request and leaves components and metadata working. Apex questions get no answer, the log and **Tatzeroko: Show Status** say why, and a rescan starts a new engine and document store, as after any other engine failure.
