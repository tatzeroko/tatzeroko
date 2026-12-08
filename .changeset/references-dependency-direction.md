---
"@tatzeroko/language-server": patch
---

Fix Find All References across declared package dependencies.

Asked at an Apex declaration, references left out every use in a project whose package declares a dependency on the declaring package, and asked from a use, they left out uses in other dependent projects. A use in another project now counts when its own package declares the dependency, so the answer no longer depends on where the question is asked. Uses in projects that declare no dependency stay out unless `tatzeroko.experimental.crossProjectApex` is on, and asked from such a project, where go to definition gives nothing, references now give nothing too.
