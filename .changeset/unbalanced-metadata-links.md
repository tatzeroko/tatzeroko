---
"@tatzeroko/language-server": patch
---

Stop naming a field's object from the nesting of a layout, quick action, other object metadata or flow whose tags do not balance, as after a bad merge. With `</relatedLists>` missing, a layout's own fields were linked as certain to the related list's child object, so go to definition and find references sent them to the wrong field. In such a file a field's object is now left open and its link is uncertain. The same holds for a related list or flow record into which a bad merge joined two, naming two different lists or objects. Links whose name is written in full, such as an Apex class or `Child__c.Lookup__c`, are unchanged, and so are well-formed files and other object metadata without related lists.
