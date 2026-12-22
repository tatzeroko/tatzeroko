---
"@tatzeroko/language-server": patch
---

Leave out of find references an Apex file that changed on disk before the change was indexed, rather than reading its new text against its old declarations. A declaration could come back as a use of another at an offset that no longer held it, for example right after `git checkout` or an edit outside the editor. Such a file is indexed again at once, so the next search finds its uses.
