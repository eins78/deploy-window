---
"deploy-window": patch
---

The message that `list` and `end` read back from a silence comment now gets the same clean-up as a typed message: control, format and line-separator characters become spaces, and the text is cut to `limits.max_message_length` code points. Before, only the typed message was cleaned (DWA-MSG-002).
