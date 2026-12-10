---
"@tatzeroko/language-server": minor
"tatzeroko-vscode": minor
---

Experimental: bind a Salesforce project to an org with `tatzeroko.experimental.orgBindings` (folder to Salesforce CLI alias). Tatzeroko reads that org's schema snapshot from its own cache, for the org and user the alias meant when bound, and never contacts the org itself; the status shows each binding, when its snapshot was captured, and why it has none.
