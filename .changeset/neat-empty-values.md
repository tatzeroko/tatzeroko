---
"@tatzeroko/language-server": patch
---

A declaration with `=` and no value, as in `Integer x = ;`, is now a syntax
error, so its type is no longer read as whole.
