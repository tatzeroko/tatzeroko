---
"@tatzeroko/language-server": minor
---

Answer type hierarchy and go to implementation in Apex. **Show Type Hierarchy** on a type lists the types it directly extends or implements and those that directly extend or implement it, across the projects that may see each other; **Go to Implementations** on a class or interface lists the classes below it at any depth. Only types the files decide are listed, and the prepared type's detail says what is left open: supertypes that may mean several types or resolve to none in the workspace, a supertype list cut off, subtypes that may be missing, and a global type of a namespaced package that subscribers may extend. Implementations of methods are not answered yet. Salesforce's Apex server offers neither feature, so there is no setting; both are declared for Apex files only, so other languages keep their own.
