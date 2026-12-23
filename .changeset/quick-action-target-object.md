---
"@tatzeroko/language-server": patch
---

Link a quick action's fields to the object it creates or logs, which `<targetObject>` names, instead of the object in its file name. The fields of `Account.New_Affiliation`, which creates an Affiliation, were linked as certain to Account, so find references on the Affiliation's fields missed the action. Global actions with a target object now link their fields to it. Update actions, which name no target, are unchanged.
