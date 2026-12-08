---
"@tatzeroko/language-server": patch
---

Follow folders moved, renamed or deleted on disk, and workspace folders added after start.

Moving or renaming a folder, for example with `git mv` or a branch switch, removed its files from Tatzeroko's index until the window reloaded. The editor reports a moved folder as one event, and nothing added its files back at the new place. Navigation, references, hovers and generated types for those files were then missing. A deleted folder whose name looks like a file's, such as `classes.bak`, kept its files indexed. Both are now followed, reading only the folder that changed. In TypeScript 7 mode, scripts in a folder moved or copied in reach Tatzeroko's session too.

A workspace folder added after the server started was never indexed, and a removed one stayed indexed. Added folders are now scanned, alone, and removed folders are forgotten. With the `workspaceRoot` option set, the indexed folder stays that one.
