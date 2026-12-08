---
"@tatzeroko/language-server": patch
---

Keep TypeScript 7 mode on when its sessions close during a request.

Tatzeroko closes its TypeScript 7 sessions on purpose: when declarations gain or lose a module, when the server shuts down, and after five idle minutes. A request reading a session at that moment failed, was logged as an error and counted as a failure. Three in a row switched TypeScript 7 mode off until the server restarted. Such a request now answers nothing, as before, without being logged or counted, and the next request starts a new session. Sessions are no longer closed for idleness while a request runs. Real failures, such as timeouts and server errors, still count.
