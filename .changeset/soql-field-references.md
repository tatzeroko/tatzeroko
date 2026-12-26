---
"@tatzeroko/language-server": patch
---

**Find All References** on a field or object now lists its uses in inline SOQL in Apex. A field may also be qualified by the queried object, as in `SELECT Account.Name FROM Account`, for navigation too. A use after a relationship the workspace does not describe is listed too, though it may be another object's field of the same name.
