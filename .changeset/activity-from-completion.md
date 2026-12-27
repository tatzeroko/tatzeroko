---
"@tatzeroko/language-server": patch
---

`FROM` completion offers `Task` and `Event` when only `Activity` fields
describe them, and no longer offers `Activity`, which cannot be queried.
