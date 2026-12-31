# Changelog

## 0.5.1

### Patch Changes

- 3026e8c: The announcement of a window now says "ended" when the window ends by itself. Before, it kept the status "active" after the end time, although Grafana had expired the silences, until somebody ran `end`; a reader who saw only the status thought that alerts were still muted (issue 17). DWA sets a timer for the end time (plus 5 seconds), next to the reminder. When it fires, DWA looks in Grafana: if no live silence of the window remains, it edits the announcement to "ended" with every silence shown as ended; if a silence was extended in Grafana, it looks again at the new end time; if Grafana is slow to expire, it looks again up to 3 times. `end` and the HTTP `DELETE` cancel the timer. Windows opened over HTTP behave the same. At start DWA now rebuilds the end timer and the 5-minute reminder for the windows that are still running, so a restart no longer loses the reminder. A window that ended while DWA was down keeps the status "active" (its end time in the announcement is correct); the rebuilt announcement of a restarted window drops notes such as "partial" (DWA-ANN-004, DWA-LIM-008).

## 0.5.0

### Minor Changes

- 4231e6c: An API caller can have its own start limit: `max_starts_per_hour` in its `http.callers` entry, an integer from 1 to 100. Without it the limit stays at 10 starts per hour. Set it for a job that opens one window per host for many hosts. A reload applies a change at once. The limit for Slack users is unchanged.

## 0.4.0

### Minor Changes

- fd81171: Optional HTTP API for CI systems and deploy scripts that cannot send a slash command or post as a Slack user. It is **off by default**: without an `http` block, or with `http.enabled: false`, nothing listens, no token is read and an upgrade changes nothing. With `http.enabled: true`, DWA listens on a loopback address (`http.listen`, `http.port`; any other address is refused at validation) and a reverse proxy that you run in front adds TLS and the allowed client addresses. Two routes: `POST /v1/windows` (body: `targets`, `duration`, optional `env` and `message`) opens a window and `DELETE /v1/windows/{id}` ends one. A window opened over HTTP is the same window as one opened with `/deploy start` (same silences, marker, announcement, reminder, audit trail and checks, serialized per channel with the Slack commands), posted by the app as itself and shown as opened by the caller's name, for example `*ci-example* (API)`.
  
  Each caller in `http.callers` has its own bearer token (`token_env`, at least 32 characters, never shared), one `channel` that no request can change, and explicit lists of `targets` and `environments` and its own `max_duration`: there are no defaults, so a token for `integ` cannot open `prod`. A caller ends only windows of its own channel that it could have opened. Errors are JSON with fixed codes and statuses (spec section 10.2, DWA-API-011); an unauthenticated request learns nothing about the routes; each caller may start 10 windows per hour; more than 20 failed authentications in 60 seconds make further failing requests `429` (a valid token is never limited by this); bodies are limited to 8 KiB; tokens never reach a log line. A reload applies a removed caller and a changed scope; the listener, the port and a new caller or token variable need a restart.
  
  New configuration block, new log events (`api_listening`, `api_request`) and audit lines (`api_unauthorized`, `api_refused`, and `"via":"api"` on starts and ends). Setup, proxy, container and rotation notes are in `docs/operations.md`.
  
  **Compatibility.** The marker field `u` of a window opened over HTTP is `@` plus the caller name (`u=@ci-example`) instead of a Slack user id. Version 0.3.0 and older read such a silence as a foreign marker: `list` reports it and `end` does not end it. Do not downgrade while a window opened over HTTP is active. Windows opened with Slack are unchanged.

## 0.3.0

### Minor Changes

- 1b7f3b8: **Breaking (configuration):** every environment and target name in the configuration must be lowercase: the entries of `environments`, `default_environment`, the environment keys of a mute definition, and the target keys. A name with an uppercase letter is refused, with a message that names the spelling to write, for example `environment names are lowercase: write "prod"`, `mute definition keys are lowercase: write "prod"` or `target names are lowercase: write "api"`. At start DWA exits with status 2, and on `SIGHUP` it keeps the old configuration. Commands still ignore case (`start 30m PROD` finds `prod`), and label names and values (silence matchers) are data and keep their spelling. People still read the names in uppercase: every Slack message, command reply, error and help text shows environment and target names as `PROD` and `API`, though the configuration and the silence markers hold `prod` and `api`. Silences that an older version made with `env=PROD` in the marker still count as windows of `prod`. Upgrade: lowercase these names first, together with the `env_max_duration` keys (DWA-CFG-006). Version 0.2.0 already reads lowercase names, so the edited file works before and after the upgrade.
- 6074067: **Breaking (configuration):** a mute definition (one target in one environment) may have at most 99 entries. A configuration with 100 or more is refused at the path of that definition, with the message `at most 99 entries per mute definition`: at start DWA exits with status 2, and on `SIGHUP` it keeps the old configuration. Before, such a configuration was accepted, but the marker counts the entries in two digits, so every silence of that target was read back as foreign: `end` and the conflict check did not see its windows. Upgrade: split the definition into two targets, or cover several entries with one regex entry (`allow_regex: true`). A configuration with 99 entries or fewer is not affected (DWA-CFG-008).
- 512893f: **Breaking (configuration):** the keys of `env_max_duration` must be lowercase, for example `env_max_duration: {prod: 1h}`. A key with an uppercase letter is refused, with the message `env_max_duration keys are lowercase: write "prod"`: at start DWA exits with status 2, and on `SIGHUP` it keeps the old configuration. A lowercase key still caps the environment of any spelling (`prod` caps `PROD`), and commands still ignore case. Before, two keys that differed only in case (`{PROD: 1h, prod: 3h}`) both named one environment and the later key won. Upgrade: lowercase the keys first. Version 0.2.0 already reads lowercase keys, so the edited file works before and after the upgrade (DWA-CFG-006, DWA-LIM-001).

### Patch Changes

- 421b717: A message such as `Bearer x" done` made the audit line of `start` and `end` invalid JSON, because the redaction of `Bearer` values ran on the finished line and took the escaped quote for part of the value. Redaction now runs on each string before the line is written, so every line is valid JSON. A configured secret that contains a quote or a backslash is now removed as well (before, only its escaped form was in the line). A value after `Bearer` is replaced up to the next white space (DWA-AUD-001, DWA-DEP-004).
- 72f54f1: An environment named like a property that every JavaScript object has (`constructor`, `toString`, `valueOf`, `hasOwnProperty`, …) and without its own `env_max_duration` had no duration cap at all: the cap was `NaN`, so `start 99h999m` was accepted under any global or channel cap. It now gets the lowest of the global and channel caps, as DWA-CMD-006 says.
- aeb2f9a: A window of 100 hours or more (possible only with a cap of `99h60m` or more) was written as `100h` in the audit line, which the duration syntax cannot read. It is now written as `99h60m`, the form the syntax has (DWA-AUD-001). Shorter durations are written as before.
- 1a34c09: `SECURITY.md` and the specification now say that `marker_key_env` stays optional and is strongly recommended: without it the marker is plain text, so anyone who can write silences in the same Grafana organization can write one that DWA accepts (DWA-ST-006).
- d6bb734: When two windows start for the same target at the same time (two instances, which is unsupported but tolerated), the lower window id now also expires the silences of a higher window that passed its own check first. Before, only the higher window withdrew itself, so in one interleaving both stayed active and `end` refused with "Several windows match" until a window ran out. The withdrawn window gets a notice in its announcement thread, and an audit line `race_withdrew` records it (DWA-LIM-005).
- 66fe085: The message that `list` and `end` read back from a silence comment now gets the same clean-up as a typed message: control, format and line-separator characters become spaces, and the text is cut to `limits.max_message_length` code points. Before, only the typed message was cleaned (DWA-MSG-002).
- 52a09d7: With a marker key (`marker_key_env`), a signed marker on a silence that ends later than the announcement time plus `limits.max_duration` plus 10 minutes is now treated as a foreign marker: `list` reports it, and `start`, `end` and the concurrency limit ignore it. No window DWA opens can end that late. Windows of the longest allowed duration are not affected. After you lower `limits.max_duration` by a reload, a running window longer than the new maximum shows as foreign until it ends (DWA-ST-006, `docs/operations.md`).
- 9efe6b2: `end` now edits an announcement or joins its thread only when every silence of the window names the same announcement (`ts` in the marker). When they differ, `end` still ends the window, posts its reply to the channel, leaves the announcements as they are and logs `announcement_unverified`; the window still counts for `start` and the concurrency limit. DWA also logs the warning `marker_key_unset` at start when `marker_key_env` is not set: without a key, the marker does not prove who wrote it, and `SECURITY.md` says to set one (DWA-ST-004, DWA-ST-006).

## 0.2.0

### Minor Changes

- 29cf97b: Optional mention commands: with `slack.mentions: true` the app also accepts `@Deploy Window start 30m PROD -- note` in a mapped channel, for callers that cannot send a slash command (scripts, AI agents posting as a Slack user). Same grammar and allowlist as the slash command. Replies and errors go to the thread of the mention, the final result of `start` and `end` also goes to the channel, `list` stays ephemeral, and audit lines carry `via: mention`. The feature is off by default; turning it on needs the bot scope `app_mentions:read`, the `app_mention` event subscription and a reinstall of the Slack app (the bot token may change). See spec section 10.1 and `docs/operations.md`.

### Patch Changes

- be23b88: The container image now runs on Node.js 26 LTS (`NODE_VERSION=26`, was 22), and CI also tests Node 26. The supported range is unchanged: `engines.node` stays `>=22`.

## 0.1.0

### Minor Changes

- 6340089: First release: `start`, `end`, `list` and `help`; Grafana silences with a marker; configuration
  validation; Socket Mode with two connections; audit lines; `check-config --dry-run`; a container
  image with a health check (`DWA_HEALTH_FILE`).
