---
"@tatzeroko/language-server": patch
---

Find references sooner in large projects: the files that may hold uses are read from disk together, up to 8 ahead of the one being searched, rather than one after another. Answers are unchanged, and files changed on disk but not yet indexed are still left out and indexed again, as before.
