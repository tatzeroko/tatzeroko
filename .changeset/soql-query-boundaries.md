---
"@tatzeroko/language-server": patch
---

Inline SOQL queries end at their own closing bracket.

A `]` inside a string (`WHERE Name = 'a]b'`), a comment or an indexed bind (`:ids[0]`) no longer ends a query early, so fields, objects and keywords after it get definitions and hovers again. Whole bind expressions are Apex, including method calls and their arguments (`:m.get(key)`). Text that only looks like a query inside an Apex string, and a query that is not closed yet, get no SOQL answer.
