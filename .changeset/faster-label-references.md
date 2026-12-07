---
"@tatzeroko/language-server": patch
---

Faster label references on projects with many labels.

Labels, custom permissions, static resources and message channels are now found by name instead of by checking every one in the workspace. On a project with about 2,000 labels, finding all references to a label takes about a seventh of the time, and going to a label's definition about half. Answers are unchanged.
