---
"@tatzeroko/language-server": patch
---

Keep running when an editor refuses to watch files for the server.

The server asks the editor to report files changed on disk. An editor other than VS Code that refused stopped the server with an unhandled error. The refusal is now logged, and the server keeps answering; files changed outside the editor are then not followed.
