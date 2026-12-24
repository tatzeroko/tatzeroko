---
"@tatzeroko/language-server": patch
---

Keep Apex completion and signature help within the asking project and the packages it declares, as definitions and references are. A file in a project without a dependency on another is offered none of that project's classes' members and signatures. `tatzeroko.experimental.crossProjectApex` still opens all projects.
