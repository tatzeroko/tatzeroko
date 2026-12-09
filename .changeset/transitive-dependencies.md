---
"@tatzeroko/language-server": patch
---

Honour `calculateTransitiveDependencies` in `sfdx-project.json`. A package directory that sets it lists only its direct dependencies; Apex in the packages those depend on is now navigable, found by references and typed in declarations. Without the setting, nothing changes.
