---
"@tatzeroko/language-server": patch
---

Type what `@wire` delivers from an Apex method as `{ data, error }`: a wired property or handler now receives `ApexWireResult<Result>`, whose `data` is the method's result, so member access reads the wrapper instead of the bare return. The imperative call keeps its promise type.
