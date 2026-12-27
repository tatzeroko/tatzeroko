---
"@tatzeroko/language-server": patch
---

Generated TypeScript types keep the value type of an Apex map whose key is
itself generic, such as `Map<Map<Id, String>, Integer>`.
