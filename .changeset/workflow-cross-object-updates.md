---
"@tatzeroko/language-server": patch
---

Stop linking a workflow's cross-object field update to the wrong field. In a field update with a `<targetObject>`, the updated field belongs to the parent record that relationship refers to, but it was linked as certain to the workflow's own object, and the relationship field itself was linked as an object. The relationship field is now linked as a field of the workflow's object, and the updated field's object is left open, as the file does not name the parent. Field updates without a `<targetObject>` are unchanged.
