---
"@tatzeroko/language-server": minor
---

With the Rust build extracting Apex facts, completion and signature help in an open Apex document read the position from the document's Rust tree when it holds the editor's version. That tree reads a member access after `new T().` or `a.b().` mid-expression, where the TypeScript reading offered every Apex name, and it offers nothing after a method's closing brace.
