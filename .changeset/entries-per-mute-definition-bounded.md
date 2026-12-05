---
"deploy-window": minor
---

**Breaking (configuration):** a mute definition (one target in one environment) may have at most 99 entries. A configuration with 100 or more is refused at the path of that definition, with the message `at most 99 entries per mute definition`: at start DWA exits with status 2, and on `SIGHUP` it keeps the old configuration. Before, such a configuration was accepted, but the marker counts the entries in two digits, so every silence of that target was read back as foreign: `end` and the conflict check did not see its windows. Upgrade: split the definition into two targets, or cover several entries with one regex entry (`allow_regex: true`). A configuration with 99 entries or fewer is not affected (DWA-CFG-008).
