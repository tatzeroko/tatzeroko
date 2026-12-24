---
"@tatzeroko/language-server": minor
---

Add document symbols in Apex: the outline of a class or trigger, with its types, members, one symbol per field declarator and enum values, from the file's syntax only. A method's detail is its parameter types and annotations as written; a trigger is an event on its object. The server registers them for `.cls` and `.trigger` files once the workspace is first indexed. The extension's setting `tatzeroko.apex.documentSymbols` (`auto`, `always`, `off`) leaves the outline to Salesforce's Apex extension in `auto` when that extension's `advanced.capabilities.documentSymbols` is `enabled`.
