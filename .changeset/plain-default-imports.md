---
"@tatzeroko/language-server": patch
"@tatzeroko/typescript-plugin": patch
---

"Move to a new file" on a function that calls an imported Apex method no longer
fails with "Expected symbol to be a module" on TypeScript 5.7 and later, and the new file imports the method
by its `@salesforce/apex/…` name. "Go to Type Definition" on a label or schema
module name leads to its metadata.
