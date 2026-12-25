---
"@tatzeroko/language-server": patch
---

Answer go to definition, hover and references in Apex faster again.

Where nothing was found at the cursor, the custom label at it was still looked for by reading every token of the file; now only the tokens around the cursor are read. Finding references lexes the asked file once instead of twice. The answers are unchanged.
