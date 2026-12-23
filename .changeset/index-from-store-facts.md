---
"@tatzeroko/native": patch
"@tatzeroko/language-server": patch
---

After an edit, index an open document from the facts its store already read, instead of reading them from the file again; an edit in a large file is indexed in about a third of the time.
