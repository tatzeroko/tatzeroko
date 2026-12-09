---
"@tatzeroko/language-server": patch
---

Keep an edit made to an open file while the workspace is being read.

An edit to an open flow, layout or other metadata file, made while the first scan or a rescan after a change to `sfdx-project.json` was reading such files, was replaced in the index by the text read before the edit. References into that file then pointed at the old positions until it was edited again. The editor's text now wins over what was read, also when a file changed on disk is read again while it is opened or edited.
