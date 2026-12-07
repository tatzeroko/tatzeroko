---
"@tatzeroko/language-server": patch
---

Fix memory growth in TypeScript 7 mode.

Each hover or diagnostics request in `native` mode took a new TypeScript 7 snapshot and never released the previous one, so the language server and the TypeScript 7 process grew with every request until the session closed. Each session now keeps only its newest snapshot and releases the one it replaces. On NPSP, 20,000 requests now leave the server's heap at about 73 MB instead of 3.7 GB, and the TypeScript 7 process at about 275 MB instead of 2.2 GB; closing a session takes under a millisecond instead of 1.5 s. Each request now waits for the release, which adds a fraction of a millisecond.
