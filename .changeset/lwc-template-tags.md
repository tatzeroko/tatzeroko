---
"@tatzeroko/language-server": patch
---

Component tags written inside an attribute value are no longer read as components.

A template's start tags are now read one after another, with their attributes, so text such as `title="<c-card>"` is an attribute's value and gives no navigation, references or diagnostics for a component that is not used there. Real tags keep their positions and attributes.
