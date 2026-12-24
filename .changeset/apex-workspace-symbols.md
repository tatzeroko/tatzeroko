---
"@tatzeroko/language-server": minor
---

Answer workspace symbols in Apex: **Go to Symbol in Workspace** lists the types and members of every project whose name matches, best first and at most 256, each with its namespace and enclosing types. A symbol's range is read when it is chosen, from the text the engine indexed, so no file is read while the query is typed. Salesforce's Apex server offers no workspace symbols, so there is no setting.
