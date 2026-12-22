---
"@tatzeroko/language-server": patch
---

Start answering sooner when a workspace opens: files are now read while the previous batch is indexed, instead of in turn.

On NPSP the start took 278 instead of 340 ms with the native engine and 377 instead of 438 ms in WebAssembly, with the same answers and memory. A workspace closed while it is still loading no longer indexes a batch read after the close.
