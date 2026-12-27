---
"@tatzeroko/language-server": patch
---

A bare name in an inner class no longer resolves to an instance member of the
outer class, which Apex refuses: navigation, hover, signature help and
references leave it unresolved.
