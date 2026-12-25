---
"@tatzeroko/language-server": patch
---

Find all references on an Apex interface method also lists the calls of a superclass method that a class below the interface inherits to implement it, for example the calls of `getRecords` on a class whose subclass implements the interface with it.
