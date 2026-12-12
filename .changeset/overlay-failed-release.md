---
"@tatzeroko/language-server": patch
---

Close a TypeScript 7 session whose server refused to release a snapshot, once the request that saw the refusal has answered. The client frees the snapshot either way, but the server keeps its own copy until the session stops, so a server that kept refusing releases retained one snapshot per request for the life of the session. The refusal is logged once per session, and a failed release still answers from the newer snapshot without counting as a request failure.
