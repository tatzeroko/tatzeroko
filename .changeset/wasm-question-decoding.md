---
"@tatzeroko/language-server": patch
---

Uses less memory in the WebAssembly build: Apex questions are read by small functions, so V8 no longer needs a large amount of compiler memory to optimize one of them.
