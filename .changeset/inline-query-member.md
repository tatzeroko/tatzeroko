---
"@tatzeroko/language-server": patch
---

Go to a field read directly on an inline SOQL query, `[SELECT … FROM Account LIMIT 1].Name`, as on one record of the queried object; the query itself keeps the type `List<Account>`.
