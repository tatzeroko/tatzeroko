---
"@tatzeroko/language-server": patch
---

With TypeScript 7, also drop false implicit `any` errors on destructured and rest callback parameters
that Apex imports type, and keep the legitimate one for a parameter such as `x = []`, which read as
typed.
