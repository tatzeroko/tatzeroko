---
"@tatzeroko/language-server": patch
---

Find child relationships whose lookup is declared in a dependency of the same namespace, so subqueries such as `(SELECT Qty__c FROM Items__r)` navigate when the lookup lives in a package the project depends on.
