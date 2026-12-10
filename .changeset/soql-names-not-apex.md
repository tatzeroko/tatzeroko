---
"@tatzeroko/language-server": patch
---

Stop reading a bare name in inline SOQL, such as a field in `WHERE Name = :name`, as an Apex variable, member or class of the same name, which find all references could list.
