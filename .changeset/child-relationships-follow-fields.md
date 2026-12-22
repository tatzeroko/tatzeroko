---
"@tatzeroko/language-server": patch
---

Answer a child relationship, such as `Children__r`, exactly when the lookup it comes from is answered. When package directories in reach declared that lookup differently, the field was left unanswered but the relationship still navigated through one of the declarations; it now gives no answer either. When they declared it identically, the field was answered but the relationship was not; it now is, from the same file as the field.
