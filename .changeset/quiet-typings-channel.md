---
"@tatzeroko/language-server": minor
"@tatzeroko/typescript-plugin": minor
---

Editors that cannot call `configurePlugin` can receive Apex and metadata types.
The server's `typingsChannel` initialization option serves them on a private
local socket, and `@tatzeroko/typescript-plugin/standalone` reads them. VS Code
does not use either.
