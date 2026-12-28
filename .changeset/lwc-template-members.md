---
"@tatzeroko/language-server": patch
---

Resolve a template expression such as `{heading}` or `onclick={handleSave}` to the member of the component's class, for definition, hover and the template's own references. Asked for with the `lwcTemplateNavigation` initialization option; off by default.
