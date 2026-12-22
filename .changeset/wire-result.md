---
"@tatzeroko/language-server": patch
---

Type what `@wire` delivers from an Apex method. With the decorator types of `lwc` 8 and later, a wired Apex property or handler whose type is not `{ data?, error? }` of the method's result is now an error, where any type was accepted before; calling the method directly still returns its result. The LWC typings that Salesforce's extension installs accept any wired type, so nothing changes with them. Contributed by @juanjopolo25 in #246.
