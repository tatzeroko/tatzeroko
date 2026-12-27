---
"@tatzeroko/language-server": patch
---

An unresolved interface no longer leaves Apex superclass questions undecided:
protected members of unrelated classes are not offered to a class that
`implements` a missing interface, and member implementations list only
unresolved superclasses among the outside types.
