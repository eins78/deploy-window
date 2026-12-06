---
"deploy-window": patch
---

When two windows start for the same target at the same time (two instances, which is unsupported but tolerated), the lower window id now also expires the silences of a higher window that passed its own check first. Before, only the higher window withdrew itself, so in one interleaving both stayed active and `end` refused with "Several windows match" until a window ran out. The withdrawn window gets a notice in its announcement thread, and an audit line `race_withdrew` records it (DWA-LIM-005).
