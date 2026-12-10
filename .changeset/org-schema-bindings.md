---
"@tatzeroko/language-server": minor
"tatzeroko-vscode": minor
---

Experimental: bind a Salesforce project to an org with `tatzeroko.experimental.orgBindings` (folder to Salesforce CLI alias), and run **Tatzeroko: Sync Org Schemas** to describe that org's objects into Tatzeroko's own cache. The sync runs in a separate process (`tatzeroko-org-sync`), uses the Salesforce CLI's session for the alias without storing credentials, only reads, and can be cancelled; a failed or cancelled sync keeps the snapshot in use. Snapshots are kept per org and user; an alias that later names another org or user is not followed until confirmed. The status shows each binding, when its snapshot was captured, and why it has none.
