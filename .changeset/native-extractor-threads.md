---
"@tatzeroko/language-server": patch
---

The native Apex facts build stops its threads when the server stops, and joins them before it lets go of the addon. A thread left running could crash a worker thread's exit on Windows.
