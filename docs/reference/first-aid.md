# HyperCalendarBot process first aid

The incident controller calls this helper on the production Docker host, using only the
existing authorized host access and a root-owned copy installed from reviewed code. It is
not installed by the release activator or by the watcher. Do not grant the watcher access
to Docker, change SSH permissions, or pass an alert payload as a command.

```sh
python3 -I /opt/hypercal/scripts/hcb-first-aid.py
python3 -I /opt/hypercal/scripts/hcb-first-aid.py --recover "$INCIDENT_EPOCH" \
  --expect-boot "$CONTAINER_ID" "$IMAGE_DIGEST" "$STARTED_AT"
python3 -I /opt/hypercal/scripts/hcb-first-aid.py --reconcile
```

The default call does not mutate the container or write state. Use `--recover` only after
repeated default calls return `declined / explicit_recovery_required` for the same
`observation.boot`. Pass its `container_id`, `image` and `started_at` in that order as
`--expect-boot`. Use a stable positive Unix epoch second across attempts to reconcile the
same incident and a strictly newer one for subsequent incidents. Never map `/ready`,
provider or validator alerts, user silence,
or a failed remote connection to `--recover`. An absent or invalid JSON result is unknown,
not permission to repeat the action. Allow at least 90 seconds for a recovery call,
including up to 20 seconds for Docker's reply.

Two process failures at least five seconds apart are required. The second sample and the
final recheck run under nonblocking exclusive `flock` on `/run/lock/odroid-deploy.lock`.
The helper verifies the production Compose service, its port publication and its built-in
check, then requires at least 180 seconds of process uptime. Only a refused loopback
connection or the exact `/health` response `503 bot not started` qualifies, and only when
Docker reports the bot check as `unhealthy` and the Redis check as `healthy`. A timeout
could be the bot's datastore connection hanging, so it cannot authorize a restart. An
unexpected response, a missing or held lock, or a stopped or paused container cannot trigger a
restart. Set `/var/lib/hcb-first-aid/paused` before planned maintenance, while holding the
deploy lock; keep it until work is complete. Other manual Docker operations must coordinate
with the same lock or pause the controller: Docker has no conditional restart by boot time.

Before invoking Docker by full container ID, the helper atomically reserves the attempt
in `/var/lib/hcb-first-aid/receipt.json` (owner only). It stores probe codes, timestamps,
and the container generation, never environment, HTTP bodies, Docker error text, or user
logs. The action requests a 10-second graceful stop and restarts the existing container
without recreating it, touching Redis, migrating data, rolling back a release or replaying jobs.
The Docker command holds the deploy lock even if the helper is interrupted, until the
command exits or hits its deadline. The daemon may still complete an accepted request.
A previous unresolved attempt blocks new incidents. Once reconciliation is recorded, the
30-minute cooldown runs on the host's elapsed clock, not wall time.

One JSON line on standard output; exit 0 means a verdict was emitted, not that the bot is
live. Exit 2 means invalid command syntax. The JSON keys are `outcome`, `reason`, `escalate`,
`observation` (nullable), and `incident` (nullable Unix second).

| `outcome` | Controller action |
| --- | --- |
| `attempted` | Docker acknowledged the command; verify service recovery with `--reconcile`. |
| `pending` | Allow startup grace and call `--reconcile` on a later tick. Do not issue another restart. |
| `recovered` | Docker and loopback `/health` confirm the bot is answering. This does not prove AI readiness or what restored it. `--reconcile` records this result and can return it again if its first reply was lost. |
| `declined` | No new restart issued. Respect maintenance; sample again after transient lock contention. |

Route `escalate: true` on **any** outcome to the existing controller for diagnosis; preserve
reconciliation and do not issue another restart. If Docker or transport completion is
unknown, check the observed boot and `/health`. No observed restart or recovery after
200 seconds escalates. A replacement that has stopped escalates without waiting; one
that is running gets 180 seconds for startup. Successive young boots cannot extend
the six-minute reconciliation deadline. Only a
confirmed recovery clears an unresolved attempt; this helper neither starts agents nor
sends notifications.
