---
"@tatzeroko/language-server": patch
---

Type hierarchy and implementations no longer confirm types in an Apex
inheritance cycle: the edge that closes one is left out and the answer is
incomplete.
