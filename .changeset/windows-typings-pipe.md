---
"@tatzeroko/language-server": patch
"@tatzeroko/typescript-plugin": patch
---

Serve standalone typings on Windows, over a named pipe on which the server and the plugin prove to each other that they were given the same secret. Pass `secret` (at least 32 random characters) in the `typingsChannel` initialization option and to `@tatzeroko/typescript-plugin/standalone`; without it the channel stays off on Windows. Unix sockets are unchanged.
