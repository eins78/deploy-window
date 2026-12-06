---
"deploy-window": patch
---

With a marker key (`marker_key_env`), a signed marker on a silence that ends later than the announcement time plus `limits.max_duration` plus 10 minutes is now treated as a foreign marker: `list` reports it, and `start`, `end` and the concurrency limit ignore it. No window DWA opens can end that late. Windows of the longest allowed duration are not affected. After you lower `limits.max_duration` by a reload, a running window longer than the new maximum shows as foreign until it ends (DWA-ST-006, `docs/operations.md`).
