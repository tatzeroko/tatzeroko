---
"@tatzeroko/language-server": patch
---

Find child relationships declared in a dependency of another namespace, so a managed subquery such as `(SELECT ns__Label__c FROM ns__Gadgets__r)` navigates and completes from code that writes the namespace prefix.
