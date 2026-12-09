---
"@tatzeroko/language-server": patch
---

Follow a folder moved back when the editor reports only its arrival.

VS Code on Linux has reported a component folder moved back to where it came from only as created there, never as deleted from where it had been. The component then stood at both places, and as Tatzeroko does not choose between duplicates, navigation and types for it were missing until the window was reloaded. When a folder arrives, files elsewhere with the same names are now checked on disk, and those that no longer exist are forgotten. Files that still exist, or are open in the editor, are kept.
