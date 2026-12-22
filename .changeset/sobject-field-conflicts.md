---
"@tatzeroko/language-server": patch
---

Give no answer for an SObject field that package directories in reach declare differently, such as a lookup in one and a checkbox in another, instead of the declaration of whichever file was read last; the answer could change on a save that changed nothing. Declarations that differ only in letter case still agree, and a describe file no longer fills in such a field. Contributed by @jay23606 in #259.
