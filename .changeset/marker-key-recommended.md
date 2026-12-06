---
"deploy-window": patch
---

`SECURITY.md` and the specification now say that `marker_key_env` stays optional and is strongly recommended: without it the marker is plain text, so anyone who can write silences in the same Grafana organization can write one that DWA accepts (DWA-ST-006).
