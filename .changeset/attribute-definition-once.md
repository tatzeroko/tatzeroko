---
"@tatzeroko/language-server": patch
---

Show one place for a component attribute beside Salesforce's LWC extension.

Go to definition on an attribute that sets an `@api` member now answers with a `LocationLink` whose target range is the member's whole declaration, decorator included, and whose target selection range is the member's name. Both extensions then answer with the same place, which VS Code shows once, instead of listing the member twice because their ranges differed. Without Salesforce's extension the declaration opens with the name selected, and hovers, peek and the TypeScript 7 path are unchanged ([#118](https://github.com/tatzeroko/tatzeroko/issues/118)).
