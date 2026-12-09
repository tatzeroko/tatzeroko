---
"@tatzeroko/language-server": patch
---

Answer go to definition and hover in Apex files faster where nothing is found at the cursor.

Where the platform's `Label` is in scope, a definition request that found nothing at the cursor, such as on a keyword or in a comment, lexed the whole file a second time to look for a custom label there, and a hover looked for inline SOQL twice. On NebulaLogger, asking at every seventh identifier of every Apex file, the 95th percentile fell from 4.0–4.1 ms to 2.9–3.0 ms for definitions and from 4.1–4.4 ms to 2.9–3.0 ms for hovers, with the same answers. Other projects gain in proportion to how many such positions their requests land on.
