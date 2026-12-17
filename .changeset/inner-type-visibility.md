---
"@tatzeroko/language-server": patch
---

Judge an inner Apex type by the types that enclose it too: a `global` inner type of a non-`global` outer type no longer crosses namespaces, and an inner type is `@NamespaceAccessible` only when its outer types are as well.
