---
"@tatzeroko/language-server": patch
---

Keep the paragraphs, line breaks and tags of ApexDoc comments in the types of Apex methods imported into components.

Hovers on an imported Apex method ran an ApexDoc comment together into one paragraph. They showed `@description` as text, and attached `@throws`, `@example` and `@see` to the parameter or return text before them, so an example's code lost its lines. Descriptions now keep their paragraphs and line breaks, and `@description` is read as the description. `@throws` (and `@exception`), `@example`, `@see` and `@deprecated` become the JSDoc tags of the same name, and an example keeps its code as written. Other tags, such as `@author`, are left out, and banner lines of asterisks are ignored. An `@word` in the text, such as an annotation, is shown as code, since TypeScript would otherwise take it for a tag.
