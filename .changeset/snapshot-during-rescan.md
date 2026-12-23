---
"@tatzeroko/language-server": patch
---

Keep an org schema snapshot that arrives while the workspace is scanned. A snapshot set, replaced or cleared while the server started or rescanned was lost until the next rescan: completion and hovers on that project's SObjects answered without it, or with the cleared one.
