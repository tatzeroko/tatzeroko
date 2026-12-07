---
"@tatzeroko/language-server": patch
---

Faster label references on projects with many labels.

Labels, custom permissions, static resources and message channels are now found by name instead of by checking every one in the workspace. On a project with about 2,000 labels (NPSP), finding all references to a label took about an eighth of the time, and going to a label's definition about half. Projects with few labels gain little. Answers are unchanged.
