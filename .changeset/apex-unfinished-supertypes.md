---
"@tatzeroko/language-server": patch
---

Treat an unfinished Apex `extends` or `implements` list, such as `implements Runner, {`, as open while it is typed: a supertype may still follow. Completion in a class whose `extends` clause is unfinished offers protected members of other classes, since the superclass still to be typed may declare them; an unfinished `implements` list does not, since an interface never makes the class a subclass. While a list is unfinished, an argument of the class's type no longer rules out an overload whose parameter type the class may still extend or implement, so go to definition and signature help may list more candidates. A call whose only candidate is a method with an unfinished parameter list is still listed in references and still navigates.
