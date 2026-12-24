---
"@tatzeroko/language-server": patch
---

Treat an unfinished Apex `extends` or `implements` list, such as `implements Runner, {`, as open: a supertype may still be typed. What the class inherits is no longer taken as known, so completion offers protected members of a class the list may still name, and references to its methods are no longer reported complete. A use whose only candidate is a method with an unfinished parameter list is still listed in references and still navigates, but the engine no longer reports it as a certain use.
