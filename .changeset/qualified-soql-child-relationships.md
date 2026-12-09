---
"@tatzeroko/language-server": patch
---

Resolve child-relationship subqueries that name their parent, such as `(SELECT Quantity__c FROM Invoice__c.Lines__r)`.

Fields in such a subquery are now looked up on the relationship's child object, not on the parent. Go to definition reaches the child's fields, the relationship and the parent object. Standard relationships such as `Account.Contacts` still give no answer, as before. Contributed by @juanjopolo25 in #155.
