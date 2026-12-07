---
"@tatzeroko/language-server": patch
---

Faster Apex references and declarations on large projects.

Finding references in Apex, and generating the declarations that components use, spend less time working out which project a file belongs to and what an object looks like from it. On large public projects, reference searches take between a fifth and two thirds less time, and declarations are generated in half the time or less. This recovers the time that v0.3.0's visibility fixes added. Answers are unchanged: what is kept about objects is forgotten whenever object metadata, describe files or the workspace's projects change.
