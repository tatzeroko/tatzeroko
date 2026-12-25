---
"@tatzeroko/language-server": patch
---

Start sooner in projects with many generated SObject classes (`.sfdx/tools/sobjects`). The classes in each batch of files the server loads are now read together, in one call to the Apex engine and on its threads in the native build, instead of one call each with every declaration of the class. Reading files from disk still sets the pace of the start. Answers are unchanged.
