---
"@tatzeroko/language-server": patch
---

Roll-up summary fields take the type of what they summarise.

COUNT and SUM roll-ups stay numbers. MIN and MAX roll-ups of a date or date/time field are now a `Date` or `Datetime` in Apex and a string in the declarations components see, instead of a number. A roll-up whose summarised field cannot be found from its own project, or whose operation or field type is not one Salesforce allows, gets no type rather than a guessed one.
