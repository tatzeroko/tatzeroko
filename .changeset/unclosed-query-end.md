---
"@tatzeroko/language-server": patch
---

An inline SOQL query still being typed, its `]` not yet written, now ends where Apex resumes: before the next member declaration (`@IsTest static void …`, `public void …`, a nested class) or the next statement (`if (`, `return`, `insert`, a local declaration), as the Rust parser ends it. Before, it ran on to the next `;`, `{` or `}`, so the next method's annotations, modifiers, name and parameters counted as part of the query, and go to definition and hover answered nothing there. Names a query shares with Apex, such as `:new Set<Id>{…}`, `:this.id`, `null` and `FOR UPDATE`, are still read as part of it.
