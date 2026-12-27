# PhoneBox feed

Sends the open tasks of It's a Plan and Microsoft To Do to the `plan-tasks` and `ms-todo` plugins, from a server.

    Plan, To Do  <-- reads --  this service  -- POST, publish key -->  telemetry dashboard  -- MQTT, read key -->  PhoneBox

It only reads from both services and opens no port, so it needs no domain. PhoneBox can hold one MQTT connection and is
already connected to the dashboard, so the values go through it. The dashboard keeps them in memory only.

## Set up

1. **Dashboard:** in the settings of the dashboard app, set
   `PHONEBOX_PUBLISH_KEY` and `PHONEBOX_READ_KEY` (two different random values of 32 characters or more), deploy.
2. **This service:** deploy `docker-compose.yml` in Coolify with the variables below. Keep the volume `/data`: it holds the To Do
   sign-in. Run one copy only.
3. **To Do:** open the container's log, go to the address it shows and enter the code. A new code appears when one expires.
4. **PhoneBox**, *Settings › General › MQTT*: change the password to `PHONEBOX_READ_KEY` and add one subscription per project
   and list. `python /app/feed.py --subscriptions` in the container prints them (topic `phonebox/<key>`, key `<key>`, no field,
   no unit). PhoneBox takes at most 32. A new project or list needs a new row.

| Variable | |
|---|---|
| `PLAN_API_URL`, `PLAN_API_KEY` | the Plan API and a key for it; without the key, Plan is skipped |
| `TODO_ENABLED` | `false` skips To Do |
| `MS_TENANT`, `MS_CLIENT_ID` | default `organizations` and Microsoft Graph Command Line Tools; the app must allow public client flows and `Tasks.Read` |
| `PUBLISH_URL`, `PUBLISH_KEY` | the dashboard's address (https, or a Docker name such as `http://dashboard:8080`) and its `PHONEBOX_PUBLISH_KEY` |
| `INTERVAL_SECONDS` | default 60, at least 30; a value disappears from PhoneBox after three missed rounds (at least 180 s) |
| `TZ` | default `Europe/Athens` in the compose file; the day of a To Do due date depends on it |

The To Do token is in `/data/todo-refresh-token`, readable only by the container's user and replaced at every renewal; it is
not encrypted. The log never holds titles, keys or tokens, only the short sign-in code. To cut the access, revoke the sign-in in
the Microsoft account and delete the volume.

## Orca agents of a server

`orca_feed.py` runs on the server that hosts Orca, as `orca-feed.service`. It reads the running container and posts one
value: topic `phonebox/orca-server`, key `orca-server`.

## Test

    python -m unittest discover tests

With `DASHBOARD_DIR` set to the patched and built `dashboard/server`, it also tests the real dashboard over MQTT.
