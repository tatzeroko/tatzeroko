---
"@tatzeroko/language-server": patch
---

Read inline SOQL from tokens for go to definition and hovers, so that comments and nested parentheses no longer hide a query's object.

A comment inside a query, such as `/* it's */`, no longer hides its fields; and a subquery whose WHERE nests parentheses no longer hides the outer query's object. A bind that continues on the next line (`:records\n.Id`) is now read as Apex throughout. In a subquery that names its parent (`FROM Invoice__c.Lines__r`), a parent other than the outer query's object now gives no answer instead of a guess.
