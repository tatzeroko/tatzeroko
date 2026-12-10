---
"@tatzeroko/language-server": minor
"tatzeroko-vscode": minor
---

Go to definition on a field only the org schema snapshot has now opens a read-only `tatzeroko-org:` document of that
object, from the snapshot generation that gave the answer, instead of the cache's data file. It still opens after a
later sync replaces and prunes that generation.
