# Operations

How to install, run and maintain Deploy Window. The requirements are in `docs/spec.md`; the ids
in brackets point there.

## Install

1. Create the Slack app from `manifest.example.yaml` (change the command if `/deploy` is taken by
   another app in the workspace). Install it to the workspace. Create an app-level token with the
   scope `connections:write`. Add `usergroups:read` to the bot scopes only if the configuration uses
   `allow_usergroups`.
2. Invite the app to every mapped channel (`/invite @Deploy Window`).
3. Create a Grafana service account with the actions `alert.instances:read`,
   `alert.instances:create` and `alert.instances:write` (on Grafana OSS the fixed roles for alert
   instances), and a token with an expiry date (DWA-GRA-003).
4. Write `/etc/deploy-window/config.yaml` from `config.example.yaml` or
   `config.free-plan.example.yaml`, and `/etc/deploy-window/env` from `deploy/env.example` (mode
   `0600`). Check it: `DWA_CONFIG=/etc/deploy-window/config.yaml node dist/main.js check-config`.
   With `max_matched` set, also run `check-config --dry-run` (it needs `DWA_GRAFANA_TOKEN`) to see
   how many alerts each entry matches now.
5. Build the app (`pnpm install --frozen-lockfile && pnpm build`), copy it to `/opt/deploy-window`,
   install `deploy/deploy-window.service.example` as `/etc/systemd/system/deploy-window.service`, and
   start it. Run one instance per Slack app and Grafana (DWA-DEP-005).
6. Add the guard alert from `deploy/alert-rule.example.yaml` (DWA-OPS-005).

The service needs outbound HTTPS and WSS to `*.slack.com` and to the Grafana URL. It listens on no
port, unless you turn on the HTTP API (see "HTTP API" below). At start it logs `self_check_slack` and `self_check_grafana`; a failed Slack check ends the
process and systemd restarts it.

## Container

Each release publishes the image `ghcr.io/eins78/deploy-window:X.Y.Z` for `linux/amd64` and
`linux/arm64`; a stable release also moves `latest`. Pin the exact version in production. The image
runs as the user `node`, listens on no port (unless the HTTP API is on) and holds no secret.

```yaml
services:
  deploy_window:
    image: ghcr.io/eins78/deploy-window:X.Y.Z
    restart: unless-stopped
    env_file: deploy-window.env          # the three tokens, mode 0600, outside any repository
    volumes:
      - ./config.yaml:/etc/deploy-window/config.yaml:ro
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    stop_grace_period: 30s               # DWA drains running commands for up to 20 s
```

These settings meet DWA-DEP-001 for a container. Check the configuration with the same image:
`docker compose run --rm deploy_window check-config --dry-run`.

- **Health:** the image sets `DWA_HEALTH_FILE=/tmp/deploy-window.alive` and a `HEALTHCHECK` that
  fails when the file is older than 60 seconds. DWA writes it only while a Slack connection is up
  (DWA-OPS-007), so `docker ps` shows `unhealthy` when Slack is unreachable. The check needs a
  writable `/tmp`.
- **Reload:** `docker kill -s HUP <container>` reloads the configuration, as `systemctl reload` does.
  Node is PID 1, so the signal reaches DWA directly.
- **Grafana on the same host:** a plain `http` Grafana URL is valid for a loopback address only
  (DWA-DEP-002). Inside a container, the host's address is not loopback. Use the Grafana `https` URL,
  or run a TCP forwarder in the container's network namespace that listens on `127.0.0.1` and
  forwards to Grafana, and point `grafana.url` at `http://127.0.0.1:<port>`.

## Mention commands (optional)

Mention commands (spec section 10.1) let a caller that cannot send a slash command, such as a script or
an AI agent that posts as a Slack user, run the same commands as a message: `@Deploy Window start 30m
PROD -- release 2.4`. They are off by default and use the same allowlist as the slash command.

To enable them:

1. In the Slack app (Features → OAuth & Permissions) add the bot scope `app_mentions:read`, and
   (Features → Event Subscriptions) switch events on and subscribe the bot to `app_mention`. With
   Socket Mode no request URL is needed. Or update the app from a manifest with the lines that are
   commented in `manifest.example.yaml`.
2. **Reinstall the app** (Install App → Reinstall). A new scope needs it, and the bot token may
   change. Read the bot token on the OAuth page again, write it to `/etc/deploy-window/env` (or the
   secret store you use) and restart the service. The app-level token does not change.
3. Add `mentions: true` under `slack:` in the configuration, check it (`check-config`), and reload
   (`systemctl reload deploy-window`; the key is not bound at start).
4. Check the log for `slack_connected`. Post `@Deploy Window list` in a mapped channel as an allowed
   user: `list` answers ephemerally, so the proof is an audit line `list` with `"via":"mention"`.

The caller must write a real mention, `<@U…>` (the app's bot user id), not the plain text `@Deploy
Window`; a client that sends plain text produces no event. Only the first line of the message is the
command. Replies, refusals and denials appear in the thread of the mention; the final result of
`start` and `end` also goes to the channel. To turn the feature off again, set `mentions: false` and
reload; the Slack scope can stay.

A mention is authorised by the Slack user id of the poster, like a slash command. If an agent posts
through an AI assistant's Slack connector that is linked to a person's account, the poster is that person; give an agent
its own Slack user where the audit trail should say who acted, and put that user on the allowlist.

## HTTP API (optional)

The HTTP API (spec section 10.2) lets a CI system or a deploy script open and end a window with an
HTTPS call, when it cannot post as a Slack user. A window opened this way is the same window as one
opened with `/deploy start`: the same silences, marker, announcement and record. The app posts as
itself, and the announcement says who opened it: `started by *ci-example* (API)`. The API is off by
default; an upgrade that does not add the `http` block changes nothing, and nothing listens.

**Design.** DWA listens on a loopback address and serves plain HTTP. It does not do TLS and it does not
look at client addresses. A reverse proxy that you run in front does both. The proxy is not part of
this repository, and it must be there: without it the API is reachable from the host only.

**Enable it:**

1. For each caller (one per CI system or pipeline) create a token of at least 32 characters, for
   example `openssl rand -hex 32`, and write it to `/etc/deploy-window/env` (mode `0600`) under its own
   name. Two callers never share a token. The caller in the CI holds the same value.
2. Add the `http` block to the configuration (the example is in `config.example.yaml`):

   ```yaml
   http:
     enabled: true
     listen: 127.0.0.1        # loopback only; 127.0.0.0/8 or ::1
     port: 8080
     callers:
       ci-example:            # lowercase, at most 15 characters; shown in Slack as the opener
         token_env: DWA_HTTP_TOKEN_CI_EXAMPLE
         channel: C0EXAMPLE01 # the channel of its windows; a request never names one
         targets: [api]       # the only targets it may open or end
         environments: [integ] # the only environments it may open or end
         max_duration: 30m    # its own cap, on top of the global, channel and environment caps
   ```

   Every list is explicit. A caller has no right that its entry does not list: it cannot open `prod`
   with a token that lists `integ`, and it cannot choose the channel. Check the file with
   `check-config`.
3. Restart the service (`systemctl restart deploy-window`). The listener, the port and the callers
   are bound at start. The log shows `api_listening`. If the port is in use DWA logs `api_listen_failed`
   and exits with status 1; a missing, short or shared token exits with status 2.
4. Put a reverse proxy in front that terminates TLS and lets only the CI system's address through. A
   minimal nginx location, with a documentation address in place of the real one:

   ```nginx
   location /v1/windows {
       allow 192.0.2.10;      # the CI system's address
       deny all;
       proxy_pass http://127.0.0.1:8080;
       client_max_body_size 8k;
   }
   ```

   `/v1/windows` also covers `/v1/windows/<id>`. Do not forward other paths. Do not log request
   headers in the proxy: they hold the token.

**Use it** (the host name is a placeholder):

```sh
# open a window; the answer has the id
curl -sS -X POST https://deploy-window.example.org/v1/windows \
  -H "Authorization: Bearer $DWA_TOKEN" -H 'Content-Type: application/json' \
  -d '{"targets": ["api"], "env": "integ", "duration": "30m", "message": "release 2.4"}'
# {"window":"abcd2345","status":"active","env":"integ","targets":["api"],"starts_at":"…","ends_at":"…"}

# end it when the deploy is done
curl -sS -X DELETE https://deploy-window.example.org/v1/windows/abcd2345 -H "Authorization: Bearer $DWA_TOKEN"
# {"window":"abcd2345","status":"ended"}
```

`targets` and `duration` are required. `env` is optional when the caller's entry lists one
environment; the channel's `default_environment` does not apply. Names ignore case, as in commands.
A caller can end any window of its channel that it could have opened (inside its targets and
environments), also one that a person opened. An id that is unknown, already ended, malformed or of
another channel gives `404`, so a cleanup step in a pipeline can treat `404` as done.

**Answers.** `201` for a window, `200` for an end, otherwise `{"error": "<code>", "detail": "…"}`. The
codes are in the specification (DWA-API-011). A CI step should retry on `429` (after `Retry-After`) and
`5xx`, and treat the rest as final: `401` is a wrong token, `403` a request outside the caller's scope,
`409` an existing window (the answer names it in `conflicting`), `422` a value the rules refuse.
`502 window_failed` means the window was not opened (and was rolled back where possible): look at the
announcement. A step that gave up on a slow call must not assume that nothing happened: DWA finishes the
request it began. Run `list` in Slack, or `DELETE` the id.

**Limits.** One caller may start 10 windows per hour; `max_starts_per_hour` in its entry (1 to 100)
sets another limit, for example for a job that deploys many hosts one after the other. More than 20 failed authentications within 60
seconds, from any source, make further failing requests `429` instead of `401` (and they write no audit
line) until the minute has passed; a request with a valid token is never limited by this. Both counters
live in memory and reset at a restart.
Requests are limited to 8 KiB.

**Reload.** `systemctl reload deploy-window` applies a changed scope (`targets`, `environments`,
`max_duration`, `max_starts_per_hour`, `channel`) and a removed caller at once. A new caller, a changed `token_env` and a change
of `http.enabled`, `http.listen` or `http.port` need a restart; the reload is refused as a whole (log
line `config_reload_needs_restart`). To revoke a caller in an emergency, remove it and reload.

**Logs.** One `api_request` line per request (method, route, status, caller, milliseconds; never a header,
a query string or a body), and the audit lines of every start and end with `"via":"api"` and
`"user":"@<caller>"`. A refused request writes `api_unauthorized` (a failed authentication, with the
reason class `missing`, `malformed` or `unknown`) or `api_refused` (an authenticated request outside its
scope or malformed, with the code).

**Container.** A loopback address in a container is not reachable from outside it. Run the reverse proxy
in the container's network namespace (for example a Compose service with `network_mode: "service:deploy_window"`),
or use host networking. Do not publish the port: it would face the network without the proxy.

## Token rotation

Rotate a token when it expires, when staff change, or when it may have leaked (DWA-OPS-004).

- **Grafana service-account token:** create a new token for the same service account, write it to
  `/etc/deploy-window/env`, restart the service (`systemctl restart deploy-window`), check the log
  for `self_check_grafana` with `"ok":true`, then delete the old token in Grafana.
- **Slack bot token:** reinstall the app or use "Revoke tokens" on the app's OAuth page, which
  issues a new bot token; write it to the env file and restart.
- **Slack app-level token:** generate a new app-level token (`connections:write`), write it to the
  env file, restart, check for `slack_connected`, then revoke the old token. A leaked app-level
  token lets someone receive a share of the commands, so revoke it at once.
- **HTTP caller token:** write a new value to the env file under the caller's variable, restart the
  service, and change the secret in the CI system at the same time: the old value stops working at the
  restart. Rotate at once when a CI system's secrets may have leaked, and remove the caller and reload
  if the CI system is gone. A caller's token only opens and ends windows inside that caller's scope.
- **Marker key (`marker_key_env`):** a new key makes the silences of running windows look foreign
  (they show as "foreign marker" in `list` and DWA will not end them). Rotate the key when no window
  is active, or end the old windows by hand in Grafana (see below).
- **Lowering `limits.max_duration` (with a marker key):** a running window that ends later than the new
  maximum allows (counted from its announcement) shows as "foreign marker" in `list` and DWA will not end
  it. Lower the maximum when no window is active, or end such windows by hand in Grafana.

Running windows are not affected by a token rotation: they live in Grafana as silences.

## Upgrade

1. Read the changelog of the new release.
2. `systemctl stop deploy-window`.
3. Replace `/opt/deploy-window` with the new build (`pnpm install --frozen-lockfile && pnpm build`).
4. `DWA_CONFIG=/etc/deploy-window/config.yaml node dist/main.js check-config`.
5. `systemctl start deploy-window` and check the log for `started` and the two self-checks.

In a container: set the new version in the image tag, run `check-config` with the new image, then
recreate the container (`docker compose up -d deploy_window`) and check the log as in step 5.

A running window is unaffected: its silences stay in Grafana and end at their end time. After the
start, the log has one `active_at_start` line per active window silence (DWA-ST-007). In-memory
state is lost: the rate limit restarts. The reminder and the "ended" edit of a running window are rebuilt at start from its silences (DWA-ANN-004), except that the rebuilt announcement drops notes such as "partial". A window that ended while the app was down keeps the status "active" in its announcement; the end time in it is correct.

A configuration change does not need a restart: `systemctl reload deploy-window` sends `SIGHUP`. A
file with errors is refused and the old configuration stays (log line `config_reload_failed`).
Some keys are bound at start and need a restart: the token and key variable names, `slack.command`,
`grafana.url`, `grafana.alertmanager`, `audit_file`, `limits.instance`, and the HTTP API's `http.enabled`,
`http.listen`, `http.port` and the token variable of each caller. A reload that changes one
of them is refused as a whole (log line `config_reload_needs_restart`). Change `limits.instance`
only when no window is active: running windows keep the old prefix and become invisible to the app.

## Manual fallback

When the app is down, or a window must end and the app cannot do it:

1. Open Grafana, **Alerting → Silences**.
2. Search the silences for the marker prefix (the configured `limits.instance`, default `dwa:v1`).
   The comment of each DWA silence starts with
   `dwa:v1 w=<window id> ch=<channel id> env=<ENV> t=<target> …`.
3. Expire the silences of the window (same `w=` value). Expiring them ends the window; the next
   `list` no longer shows it.
4. Post a note in the channel, because the announcement is not updated.

To open a window without the app, create a silence by hand with the same matchers as the target's
entries in the configuration. Do not copy the DWA marker into a hand-made silence: DWA would then
treat it as its own.

The audit file (`audit_file`) is a plain file that the app appends to. To make it append-only, set
the attribute on the host (`chattr +a`) and add `LogsDirectory=deploy-window` to the unit.

## Logs

One JSON object per line on stdout (journald), with `time`, `level` and `event` (DWA-OPS-003).
Audit lines carry `"audit": true`. Tokens and token-shaped strings are replaced by `REDACTED`.

```sh
journalctl -u deploy-window -o cat | jq -c 'select(.audit)'
```
