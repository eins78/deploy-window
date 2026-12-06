---
"deploy-window": patch
---

A message such as `Bearer x" done` made the audit line of `start` and `end` invalid JSON, because the redaction of `Bearer` values ran on the finished line and took the escaped quote for part of the value. Redaction now runs on each string before the line is written, so every line is valid JSON. A configured secret that contains a quote or a backslash is now removed as well (before, only its escaped form was in the line). A value after `Bearer` is replaced up to the next white space (DWA-AUD-001, DWA-DEP-004).
