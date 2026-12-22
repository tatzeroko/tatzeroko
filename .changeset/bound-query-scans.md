---
"@tatzeroko/language-server": patch
---

Answer hover, go to definition and other Apex questions about an open document faster.

Each question scanned the document's whole text for a `select` word and walked its whole syntax tree for queries, and where no name answered it read every token for a custom label. Now only the tokens around the cursor are read. On NebulaLogger's two largest open classes (197 and 227 KiB) the median hover fell from 0.25 and 0.18 ms to 0.03 and 0.05 ms natively, and from 0.32 and 0.26 ms to 0.06 and 0.10 ms in WebAssembly, with the same answers. Questions about files that are not open are 5–13% faster.
