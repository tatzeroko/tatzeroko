---
"@tatzeroko/language-server": patch
---

Find all references on an Apex interface method also lists the calls of a superclass method that a class below the interface inherits to implement it. For example, the calls of `fflib_SObjects.getRecords`, which `fflib_SObjectDomain` inherits to implement `fflib_ISObjectDomain.getRecords`.
