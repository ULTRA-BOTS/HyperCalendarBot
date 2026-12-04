---
migration: 072_google_push_revisions
rollback-compatible: yes
data-deletion: no
---

# Google push revisions

Adds `events.google_push_revision`, `events.google_binding_generation` and
`users.google_connection_generation`, each a non-null integer initially zero.
No existing event, credential, sync marker or external identifier is rewritten.

SQLite triggers increment the event payload revision for changed fields that can
affect its Google projection, recurrence/lifecycle or owner. They observe normal
repositories and direct SQL, including an older application binary. A separate
binding generation advances when the calendar, external event ID or owner changes.
Returning values to a previous value still advances the generation twice. Sync
status, etag, timestamps and acknowledgements do not advance the payload revision.
The existing `sync_version` Google marker keeps its existing pull-policy meaning.

Explicit OAuth connection and disconnection methods advance the connection
generation on the user row; deleting and recreating `google_sync_state` cannot
reuse an old generation. Ordinary access-token refresh does not advance it.
A new explicit connection is a new credential instance even when the user reconnects
the same account. Credential encryption/storage itself has no generation trigger.

The owner push reads its payload and all generations together, before awaiting
Google. A success only settles the matching snapshot. A stale successful create
can preserve its confirmed external ID on the same binding while leaving a newer
edit pending. If deletion won the race, the ID is kept on the soft-deleted tombstone;
if reconnect/rebinding won, a structured sync-log receipt names the original
connection generation, calendar and Google event ID. Neither path claims the
external copy was removed. Compensation/reconciliation belongs to the durable
outbox work under GH-274.

## Rollback

The preceding binary can read and write the additive schema. Leave all columns,
triggers and receipts in place; do not restore or delete calendar data. The event
revision triggers continue observing writes, but the old binary does not implement
the new acknowledgement or connection-generation checks. Rolling the image back
therefore also rolls back those behavioral guarantees. Re-upgrade normally and
reconcile any old-binding receipts before trying to mutate their external targets.

This migration does not provide a durable enqueue, an external If-Match policy,
preallocated Google IDs, or exactly-once external creation. Those remain separate
acceptance requirements; no production migration is run by the implementation task.
