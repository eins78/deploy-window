---
"deploy-window": patch
---

`end` now edits an announcement or joins its thread only when every silence of the window names the same announcement (`ts` in the marker). When they differ, `end` still ends the window, posts its reply to the channel, leaves the announcements as they are and logs `announcement_unverified`; the window still counts for `start` and the concurrency limit. DWA also logs the warning `marker_key_unset` at start when `marker_key_env` is not set: without a key, the marker does not prove who wrote it, and `SECURITY.md` says to set one (DWA-ST-004, DWA-ST-006).
