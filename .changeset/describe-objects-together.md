---
"@tatzeroko/language-server": patch
---

Start sooner in projects with many generated SObject classes (`.sfdx/tools/sobjects`). The classes in each batch of files the server loads are now read together, in one call to the Apex engine and on its threads in the native build, instead of one call each with every declaration of the class. On a private project with 2,618 such classes, reading them took 65 ms and now takes 23 ms natively, and 89 ms and now 48 ms in WebAssembly; the start is ready about 20 ms sooner on either build, as reading files from disk still sets its pace. Answers are unchanged.
