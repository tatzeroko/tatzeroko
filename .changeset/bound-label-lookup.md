---
"@tatzeroko/language-server": patch
---

Answer go to definition, hover and references in Apex faster again.

Where nothing was found at the cursor, the custom label at it was still looked for by reading every token of the file; now only the tokens around the cursor are read. Finding references lexes the asked file once instead of twice. On NebulaLogger, asking at every seventh identifier of every Apex file, the 95th percentile fell from 2.7–2.8 ms to 1.4–1.5 ms for definitions and hovers, and the median of references from 0.27 ms to 0.15 ms, with the same answers.
