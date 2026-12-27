---
"@tatzeroko/language-server": patch
---

Add `tatzeroko/typedParameters`, so that with TypeScript 7 the VS Code extension no longer keeps a
false "implicitly has an 'any' type" error on a callback parameter that Apex imports give a type.
