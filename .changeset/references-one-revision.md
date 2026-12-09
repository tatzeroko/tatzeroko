---
"@tatzeroko/language-server": patch
---

Keep find references to one revision of each file while files change during the search.

Each location is now converted to a line and column in the text it was found in, not in a newer one read afterwards. A file edited in the editor during the search makes the search run once more, and if it is edited again, its locations are left out rather than misplaced. If the document asked about changes, the server answers `ContentModified`; if the client cancels, `RequestCancelled`.
