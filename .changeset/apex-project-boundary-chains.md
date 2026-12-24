---
"@tatzeroko/language-server": patch
---

Keep every step of an Apex expression within the project boundary. A chain such as `Holder.inst.` through a class of a project the file neither is in nor declares completed, gave signatures for, and navigated to members of a same-named type of the file's own project. Types of such projects, including supertypes and field types, now resolve only when `tatzeroko.experimental.crossProjectApex` is on.
