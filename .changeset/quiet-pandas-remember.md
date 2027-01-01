---
"@tatzeroko/typescript-plugin": patch
---

Declarations pushed with `configurePlugin` while tsserver had no project with an
open script are no longer lost. Scripts opened or reopened afterwards showed
types from before the change until the declarations changed again.
