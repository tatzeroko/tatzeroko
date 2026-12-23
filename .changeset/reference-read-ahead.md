---
"@tatzeroko/language-server": patch
---

Find references sooner in large projects: the files that may hold uses are read from disk together, up to 16 ahead of the one being searched, rather than one after another. On NPSP, the references of a method named in 540 files took 135 ms and now take 58 ms (native), and 161 ms and now 86 ms (WebAssembly). Answers are unchanged, and files changed on disk but not yet indexed are still left out and indexed again, as before.
