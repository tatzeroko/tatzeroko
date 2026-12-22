---
"@tatzeroko/language-server": patch
---

Keep the language server running when the Apex engine hits a defect. A panic in the native engine used to end the whole server, and with it components and metadata; in WebAssembly it left the engine broken until the editor restarted. Now the request fails, Apex questions get no answer, the log and **Tatzeroko: Show Status** say why, and a rescan starts a new engine and document store, as after any other engine failure.
