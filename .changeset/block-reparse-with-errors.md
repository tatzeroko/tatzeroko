---
"@tatzeroko/native": patch
"@tatzeroko/language-server": patch
---

Re-parse only the edited block when it has syntax errors, as code being typed does, instead of the whole file; an edit in a large file takes a fraction of the time.
