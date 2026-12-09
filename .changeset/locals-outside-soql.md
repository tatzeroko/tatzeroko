---
"@tatzeroko/language-server": patch
---

Stop reading field names in inline SOQL as local variables, and type locals of type `Case`.

In `[SELECT Id, (SELECT AccountId FROM Contacts) FROM Account WHERE Id = :accountId]`, the bind `:accountId` now goes to the parameter, not to `AccountId` inside the subquery. Names in queries no longer resolve to variables named after them, such as `IN` in `(Payment__c IN :ids …)`. A local or loop variable declared as `Case` is now typed, so its fields resolve.
