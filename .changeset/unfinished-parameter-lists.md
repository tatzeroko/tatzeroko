---
"@tatzeroko/language-server": patch
---

Treat a method whose parameter list is unfinished as having unknown parameters. While `void m(Integer a,` was being typed, its parameters so far were taken as its signature: a call could be resolved to another overload, or to none, because of them, and an `@AuraEnabled` method's generated typings rejected parameters the finished method may take. Such a method now never decides an overload or an override, find references says its results may be incomplete, signature help and completion show its parameters followed by `…`, and its `@salesforce/apex` module accepts any parameters.
