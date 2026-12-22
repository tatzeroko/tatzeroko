---
"@tatzeroko/language-server": patch
---

Give Apex answers in the same order whatever was edited before. Classes of the same name, subclasses and implementations, and the types completion offers came back in an order that depended on which files had been changed and in what order; they now come in the order of a fresh scan.
