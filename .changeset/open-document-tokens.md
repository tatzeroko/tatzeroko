---
"@tatzeroko/language-server": patch
---

Answer go to definition, hover and references in open Apex files without lexing them again.

The tokens of an open Apex document's latest text are kept, up to 2,000,000 bytes in all, so a question about the text just typed reuses them. On NebulaLogger's largest file, a keystroke followed by a definition took 4.6 ms at the median instead of 5.9–6.2 ms, and a definition alone 0.32 ms instead of 1.7–1.9 ms, with the same answers.
