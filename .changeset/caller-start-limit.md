---
'deploy-window': minor
---

An API caller can have its own start limit: `max_starts_per_hour` in its `http.callers` entry, an integer from 1 to 100. Without it the limit stays at 10 starts per hour. Set it for a job that opens one window per host for many hosts. A reload applies a change at once. The limit for Slack users is unchanged.
