---
"@tatzeroko/language-server": patch
---

Start answering sooner when a workspace opens: files are now read while the previous batch is indexed, instead of in turn.

The answers and memory are unchanged. A workspace closed while it is still loading no longer indexes a batch read after the close.
