---
"@tatzeroko/language-server": minor
---

Answer call hierarchy for Apex, outgoing calls only. **Show Call Hierarchy** on a method, constructor or trigger, at its declaration or at a call, lists what its code calls across the projects that may see each other. A call's static target is a plain entry, and a declaration the call may run instead, below the receiver's type, is marked `possible: via` that target. Ambiguous calls, calls to unfinished methods and unresolved calls are not listed; the prepared item's detail counts them and says when calls may be missing. Incoming calls are not answered yet. Salesforce's Apex server offers no call hierarchy, so there is no setting; it is declared for Apex files only, so TypeScript keeps its own in scripts.
