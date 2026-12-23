---
"@tatzeroko/language-server": patch
---

Free a rescan's Apex engine when it fails while the rescan loads; its memory was held until the server stopped. Keep the store of parsed open documents when that engine fails, or when a replaced engine fails in a reference search that started before the rescan, unless the failure reached the store; open documents were read whole until their next change. A document changed while no engine answers is forgotten by the store, so that a later engine never applies a change to older text. A failure in such a search no longer reports Apex as failed while the current engine answers.
