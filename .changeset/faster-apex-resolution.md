---
"@tatzeroko/language-server": patch
---

Faster Apex references and declarations on large projects.

Finding references in Apex, and generating the declarations that components use, spend less time working out which project a file belongs to and what an object looks like from it. Measured against v0.3.0 on public projects, reference searches took 17–62% less time depending on the project, and generating declarations took about half the time or less on the two largest (NPSP and NebulaLogger). Small projects gain little, and a single hover or definition changes little. Answers are unchanged: what is kept about objects is forgotten whenever object metadata, describe files or the workspace's projects change.
