---
"@tatzeroko/language-server": patch
---

A call that passes an inline query to a parameter taking one record, such as `one([SELECT Id FROM Account])`, now resolves to the method: it has a definition and is listed among the method's references.
