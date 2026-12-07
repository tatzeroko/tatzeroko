---
"@tatzeroko/language-server": patch
---

Faster hovers on generated declarations in TypeScript 7 mode, and unreadable files are reported.

Mapping a hover's generated declaration back to its Apex or metadata source no longer resolves the real path of every generated file in turn; it looks for the path as written and resolves links only when that fails, once per project folder. On NPSP such hovers went from about 3.4 ms to under 1 ms; other hovers change little. A file that cannot be read for a reason other than being missing, such as a missing permission, still gives no answer, but is now logged once with its error code instead of being ignored silently.
