---
"@tatzeroko/language-server": patch
---

Release a replaced TypeScript 7 session's snapshot when the overlay abandons the session, instead of leaving it to `api.close()`. That close is not awaited and its failures are ignored, so a close that is slow or never settles kept each replaced session's snapshot, with its project, symbol and type registries, alive for the rest of the process. The overlay now holds at most the current session's snapshot, and the released one is freed even when the server stops answering.
