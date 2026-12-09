---
"@tatzeroko/language-server": patch
---

Leave out of the index files opened from outside the workspace's folders.

Opening an Apex or component file from outside every workspace folder, such as an older copy of a class from another checkout opened to compare, added it to the index, and closing it kept it there. A class it duplicated became ambiguous, so go to definition and references on it and its members gave nothing until the window was reloaded, mainly in folders without `sfdx-project.json`. Such files are now ignored, whether opened, edited, changed on disk or closed.
