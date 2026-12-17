---
"@tatzeroko/language-server": patch
---

Read `isExposed` from an LWC bundle's `.js-meta.xml` and offer a component of another namespace only when it is exposed. Same-namespace use is unchanged; a missing or unreadable `.js-meta.xml` exposes nothing.
