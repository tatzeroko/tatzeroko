---
"@tatzeroko/language-server": patch
---

Select exactly a namespaced custom field's name when going to its definition.

From code outside the field's namespace, go to definition on `ns__Score__c` opened the field's file with a selection that ran past `Score__c` into the text after it, as many characters as the `ns__` prefix has. The selection now covers the name as the file writes it.
