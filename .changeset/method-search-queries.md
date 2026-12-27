---
"@tatzeroko/language-server": patch
---

Finding the references of a method or constructor no longer reads the queries
that spell its name, which made searches such as for `id` slower.
