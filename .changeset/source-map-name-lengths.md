---
"@tatzeroko/language-server": patch
---

End a generated declaration's mapped range at the name in its source file. A generated spelling can differ in length from the authored one (`Greeting` becomes `label$c$$Greeting`, and `Parent__c` becomes `Parent__r`), and the end segment and the length passed to the client came from the generated text, so go to definition selected past the name.
