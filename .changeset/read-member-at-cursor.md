---
"@tatzeroko/language-server": patch
---

Read only the member around the cursor for Apex signature help and completion, rather than every body in the file: in a 680 kB test class, p50 falls from 1.4 to 0.03 ms for signature help and from 2.0 to 0.6 ms for completion.
