---
"@tatzeroko/language-server": patch
---

Type an inline query whose aggregate is wrapped in another function, such as `[SELECT FORMAT(MIN(CloseDate)) d FROM Opportunity]`, as `List<AggregateResult>` rather than a list of rows.

Query types now come from the same SOQL reader as go to definition and hovers. A top-level query whose FROM is dotted or ends in a dot is no longer typed as a list of its first name.
