---
"@tatzeroko/language-server": patch
---

Follow files changed outside the editor in TypeScript 7 mode.

Tatzeroko's TypeScript 7 session learned only of edits in the editor. A script created, changed, deleted or renamed on disk while closed, for example by `git`, a metadata retrieval or a coding agent, kept its old contents for Tatzeroko, which then showed stale errors such as "Cannot find module" beside TypeScript 7's own until the session restarted. Changes on disk now reach the session with the next request, together however many arrive, and unsaved editor text still wins over the disk. A change to the session's `jsconfig.json` or `tsconfig.json` starts a new session, and opening a file another tool has just created no longer counts as a TypeScript 7 failure.
