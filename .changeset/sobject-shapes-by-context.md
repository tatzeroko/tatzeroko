---
"@tatzeroko/language-server": patch
---

Give an SObject a separate shape for each resolution context in generated
`@salesforce/apex` declarations, so a method imported from a dependency types
the object with the fields that project sees instead of the first project's.
