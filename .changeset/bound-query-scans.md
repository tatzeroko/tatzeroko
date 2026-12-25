---
"@tatzeroko/language-server": patch
---

Answer hover, go to definition and other Apex questions about an open document faster.

Each question scanned the document's whole text for a `select` word and walked its whole syntax tree for queries, and where no name answered it read every token for a custom label. Now only the tokens around the cursor are read. The answers are unchanged, and the cost of a question no longer grows with the size of the open file.
