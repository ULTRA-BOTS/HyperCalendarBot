# Versioned Google acknowledgements — GH-692

Architecture programme: [GH-1062](https://github.com/alex-mextner/HyperCalendarBot/issues/1062).
Durable operations: [GH-274](https://github.com/alex-mextner/HyperCalendarBot/issues/274).
Defect: [GH-692](https://github.com/alex-mextner/HyperCalendarBot/issues/692).
Working base: `60b853c9a678b93d4fe1163c5ea847aab9ba4fdb` (the reviewed PR #1054 stack).
Implementation stays in the modular monolith; this slice does not complete the outbox programme.

## Scope and order

1. Preserve the existing linked-copy pull policy and Google marker. Add separate monotonic event
   payload, external binding and credential generations. Read the payload and generations together.
2. Settle only the successful snapshot. Keep the external ID from a stale successful create when the
   same binding survives, including a soft-deleted tombstone. Preserve old-binding external results
   as unresolved receipts; never send compensation through a replacement account.
3. Bind queued pushes and auth callbacks to credential generation. A normal access-token refresh
   must neither change generation nor overwrite a reconnected account. A stale failure must not
   revoke its replacement.
4. Exercise real SQLite and production services with controlled delayed Google results, local
   edits and ABA, deletion, reconnect and binding changes. Run those adversarial tests only through
   established CI. The public-contract test is replayed against the exact baseline src tree in the same
   isolated PR CI job, with current candidate dependencies/configuration/fixture and its specific
   pending-versus-synced assertion failure. The manifest distinguishes the PR head from the merge checkout.
5. Require non-test server lint/typecheck/Knip, independent read-only correctness and security
   reviews, then draft PR CI. The draft uses the existing Stage build condition and consumes no
   shared Stage instance. Root coordinates integration of released #1054 and subsequent Stage/ship.
6. Remove the temporary branch-scoped baseline replay after its red evidence is retained and the
   released #1054 base is integrated. The final source must pass its ordinary full CI and Stage gates.

## Acceptance boundaries

- A stale acknowledgement cannot mark a later edit synced; it retains the confirmed Google ID.
  A later push uses that ID rather than inserting another copy. The public regression explicitly
  invokes this later push: it proves safe acknowledgement and reuse, not automatic durable
  rescheduling. Enqueuing the newer revision still depends on existing mutation producers; the
  SQLite-to-queue crash window remains GH-274.
- A value changing away and back is still a later revision. Sync status, etag and timestamps are
  not mutation identities. A calendar changing away and back is a different binding.
- A deleted local row stays deleted. Retaining a confirmed external ID is evidence for cleanup,
  not proof that cleanup occurred.
- Connection generations survive sync-state deletion/recreation. Token refresh is conditional
  on its captured generation; job and late error handling cannot cross a reconnect.
- Receipt persistence and link/status changes are one SQLite transaction. Unresolved external
  success requiring reconciliation survives normal sync-log retention.
- Older binaries can operate on the additive schema, but rolling back the binary also rolls
  back the new acknowledgement checks. Existing marker semantics and ordinary writes remain intact.

## Queue and receipt compatibility

All current push producers capture the connection synchronously with any saved calendar/event
identity, before notification, callback or participant-queue awaits. This includes the change
notifier, proposal expiry/rejection, add-event scene and all AI update/delete fan-out targets. Captured deletes retain their
calendar instead of assuming `primary`; a saved participant delete never substitutes today's copy.
Participant execution requires a numeric connection generation. Continuations compare the original
connection, mapping and current declined RSVP before changing a link, independently of optional
notification wiring. A late create after account replacement or decline retains the confirmed
external target without resurrecting a mapping; its receipt identifies the actual reason.
This is target/account/decline protection, not complete participant payload or authorization ABA CAS.
Both ordinary token-event and superseded-acquisition lease release use atomic compare-and-delete.
Adapters without EVAL retain the bounded TTL. Deletes of the same saved target confirm cleanup
only after a successful response or Google 410. A 404 may mean lost calendar access and retains
the original target through the bounded failure path.

An old owner create/update job with no saved external target, explicit calendar or repair receipt
is a wake-up to read current desired state. Other generation-less push jobs are unproven: the worker
makes no Google call and retains their original payload in a protected reconciliation receipt.
No generation is guessed for legacy receipts; an operator repair cannot rebind them automatically.
New terminal receipts record the actual attempted generation even when the owner row is missing,
and include a typed numeric version for a retained tombstone. Fingerprints use canonical field order.
A repair that skips its write after a binding change keeps its original unresolved receipt.
The service and worker preserve explicit dispositions: **confirmed**, **newer_local_change**,
**retained_for_reconciliation** and **skipped**. Only the first two resolve an identified old repair;
**newer_local_change** explicitly leaves the later local revision pending and does not claim it ran.

Protected receipts are evidence for later authorized reconciliation. This slice does not add an
automatic reconciler or resend old invitations. Queue acceptance remains distinct from effect
completion, and durable enqueue is still the next slice.

## Next durable slice

Persist each authorized calendar mutation and its required owner/participant sync or notification
obligations in one SQLite transaction. Outbox dispatch and retry claims must survive restart, carry
the operation/actor and connection/binding/revision, retain external IDs through deletes, and
distinguish pending, succeeded, permanently failed and unknown external outcomes. A deterministic
external create identity or durable claim remains necessary for concurrent create/retry protection;
this acknowledgement CAS is not exactly-once delivery. General AI operation identity, personal
sender policy, participant acknowledgement versions, external If-Match/conflict handling and
compensation for late old-account creates remain separate acceptance items.

## Evidence

Implementation and verification are in progress. No production migration, calendar write, Telegram
message or deployment has been performed by this implementation slice. The temporary CI replay
artifact records the exact baseline/candidate source trees, public fixture hash and raw red output.
Final PR/CI/review/deployment links will be recorded after they actually exist.

## Final producer boundary and queue-drain acceptance

Personal AI deletion carries a scoped, synchronously captured deletion context
through EventService to EventChangeNotifier. The notifier never associates an old
external target with the connection that happens to exist after participant
enqueue completes. Participant mapping snapshots survive the local cascade.

The combined tool → EventService → notifier → scheduler → worker regression
replaces both accounts while participant enqueue is suspended. Every original
target remains pinned and is retained for reconciliation without obtaining new
account credentials. A separate serial worker regression schedules an edit while
create is in flight, drains both production-scheduled jobs and checks the updated
Google title/place and local synced state. Without an edit it needs one write.
This fixture checks behavior when the producer successfully enqueues the later change;
its execution evidence still awaits CI. It does not close the SQLite-to-Redis crash window.

A missing original connection is different from an original generation whose
create has not returned an ID yet. The latter retains its generation and any late
confirmed ID on the tombstone/receipt; it is not evidence of external deletion.
Active compensation after the deletion job has already run belongs to bounded
[GH-1065](https://github.com/alex-mextner/HyperCalendarBot/issues/1065) under GH-274.

## Review corrections and remaining dispatch ownership

The owner scheduler rejects group master rows before marking them pending. The real
scene/scheduler regression also checks that member-copy pull policy stays enabled.
A participant repair rejects a replaced account before Redis inspection and checks
again after it; participant update receipts share the link acknowledgement transaction.
Skipped writes retain their returned disposition as evidence about that attempt.
It does not prove that an earlier attempt never wrote: valid push observations remain
unresolved until reconciliation establishes their external result.

Legacy Redis payloads are normalized to a typed execution context before credentials
are obtained. Required participant execution context precedes optional repository overrides.
The two existing personal delete producers remain deliberately duplicate-tolerant in this
slice. Consolidating their ownership belongs to GH-1065 common application operations;
removing one without preserving the notifier-absent fallback would lose existing writes.

The temporary CI proof initializes retained diagnostics before preflight/fetch, records
both the PR head and actual checkout plus committed fixture hash, refuses baseline-only
source paths before mutation, and verifies tracked and untracked source cleanliness after
restoration. Artifacts include the run attempt. These source changes are not CI results.


Serialized push jobs are validated before normalization or OAuth. Only an omitted
legacy generation may use the explicit owner wake-up rule. Null, strings, booleans,
fractional, negative and unsafe numeric generations are retained as unproven; none
can obtain replacement-account credentials. Zero is a valid captured generation.

An ID-less participant delete records an unresolved acknowledgement instead of
reporting confirmed cleanup or removing the remaining mapping. A late create may
supply its ID in a separate receipt after local deletion. No automatic compensation
or completed deletion is inferred from the missing mapping.

## Final captured-target and repair compatibility corrections

A captured target has both a calendar ID and an event ID; a single field cannot
silently select the current mapping. A previously queued create/update repair is
the narrow exception: its original unresolved failure receipt and its normalized
current-target form must match the same generation, fingerprint and local version
before OAuth. New repairs keep the original receipt bytes and serialize a proven
target-free wake-up when Google has not returned an ID. Incomplete deletes remain
unreplayable without reconciliation.

Unavailable OAuth also retains ID-less deletions. An owner deletion with no known
external ID preserves the local deletion but reports an unresolved external outcome.
A confirmed participant delete remains confirmed if only the local cascade removed
its matching mapping while Google answered; it never removes a replacement mapping.

Immediately before the synchronous local deletion, the notifier creates a new
enriched context for an ID acknowledged during the caller's earlier queue await.
A participant copy must retain its AUTOINCREMENT row ID, calendar and connection;
an owner copy must show exactly the first null-to-ID binding generation increment.
Other newly observed links are saved as unresolved receipts before cascade, with
their actual target and observed account generation. Previously queued jobs and
the original context are unchanged. A new row or replaced account never silently
becomes an authorized target of the earlier delete.

The public producer-to-worker fixtures cover that timing window, replacement
connections, planned-calendar repair through retained/restored Redis jobs, old
queued repair compatibility, and stale repair rejection before credentials.
These fixtures have not been executed locally; established PR CI is required.

The review suggestion to discard ID-less obligations was rejected: absence of a
local mapping is not proof that an external create never completed. Duplicate or
legacy unresolved receipts remain conservative evidence until GH-1065 implements
reconciliation and proof-based settlement. The nonblocking API/map/result-shape
cleanups are deferred to the same operation-boundary work, not hidden as completed.

## Queued deletion and evidence corrections

A queued owner delete now retains its unresolved obligation even when the live pending-event scan
cannot see the already soft-deleted or removed row. An ID observed on the original connection is
saved as evidence, not automatically deleted through a new target lookup. The public delete →
serial-worker fixtures cover missing rows, soft deletes and a create acknowledgement arriving
before the queued delete. Normal log pruning retains those receipts.

A reused Redis job ID is insufficient for reconciliation deduplication. Only an identical original
payload and full observed evidence (reason, phase, attempted target, local version and disposition)
can coalesce. Stronger later evidence and a different target/account survive independently.

Review-requested fixtures now forward captured scheduler provenance and exercise a generation-less
pull through both its processor and failed callback. Race fixtures fail on early completion and
always release and settle their held request. Newly touched fixtures use checked partial collaborators
or real SQLite rather than banned bottom-type casts. These source changes await established CI.

The proposed blanket deletion of unavailable-connection or declined-participant receipts is not
adopted here: the current token/mapping is not a durable proof of historical absence, particularly
across legacy/older-binary writers. A prior decline's queued deletion is not its confirmed completion.
Proof-based settlement and durable connection/copy history belong to GH1065. Existing conservative
evidence may therefore remain unresolved; this slice does not claim a completed reconciliation backlog.

## Review corrections before the first draft PR

- A Google DELETE response of 404 is not proof that the saved event is absent: Google also uses it when the authenticated user cannot access the calendar. Owner deletes through SyncService, captured owner deletes through the worker and participant deletes now confirm only a successful response or 410. A 404 follows the existing bounded retry/failure path and retains the original calendar, external event ID and connection generation. No access probe or replacement-account write is introduced. The older update/recreate interpretation of 404 remains a separate GH-1065 reconciliation concern.
- The exact baseline replay keeps the same public edit-during-create scenario and the same pending_push/synced assertion on commit 60b853c9a678b93d4fe1163c5ea847aab9ba4fdb. Its acknowledgement codec is isolated from candidate-only PushPayloadSchema exports, so an import error cannot masquerade as the required behavioral failure. Replay output, timeout/failure metadata and restored-source proof remain mandatory.
- Held-operation fixtures race entry against the actual request's early completion, release every owned gate and await the suspended operations before database/mock teardown. Group scheduling coverage seeds active membership and proves owner-visible retrieval before the real scheduler runs. Location scenarios explicitly reject deletion jobs that their fake transport does not implement.
- Normal installed Rig staged complexity limits apply without exemptions. Helper extraction preserves synchronous capture order, original target/connection provenance, SQLite transaction boundaries and the sequence of I/O acknowledgement guards. Full tests still belong only in established PR CI; source review or static checks do not constitute those results.

## Candidate 9: preserve uncertainty across operation attempts

The completed source review found four remaining boundaries. A retry that never reaches Google
does not prove that an earlier attempt never wrote. Reconnect and unavailable-credential receipts
therefore stay unresolved even for an ID-less create/update or a returned skipped attempt. No new
automatic replay is introduced.

An ID-less participant delete cannot select a mapping that appeared after its producer captured
the request. The worker records any later observed mapping as evidence without issuing DELETE.
The public delete fixture now drains that job while enqueue is still awaiting and before the local
cascade; an independently proven enriched deletion context remains a separate saved-target job.

A newer local event revision still prevents a terminal failure from marking that revision failed.
For DELETE, however, the captured external obligation survives pruning even when the local receipt
is superseded, including legacy receipts that lack the explicit reconciliation flag.

The existing PR and post-merge test jobs provide a disposable Redis service on a separate test-only
port. A required integration fixture sends the production OAuth release script through the real Bun
adapter to Redis and checks both the owned and replaced lease. It uses synthetic account data,
emits the token event without contacting Google, and cleans only its exact test key. A missing
endpoint fails the fixture; this source change does not claim a completed CI execution.

Historical mapping ownership after OAuth reconnect remains separate: current account generation
beside a retained old Google ID is not origin proof. The queued/in-flight fences here do not make
OAuth rebinding atomic; GH-274/GH-1065 still require proven adoption or an explicit unknown state.

## Candidate 10: keep failure evidence separate from replay authority

Terminal failure capture preserves the original DELETE calendar/event pair, including
its absence. A current mapping is stored separately as unproven observation; its missing
calendar remains null. Equality with today's mapping does not authorize a new target.

New failure receipts identify whether a complete pair came from the captured payload.
Older receipts still decode and remain available, but a DELETE receipt without that
proof cannot be manually replayed. The actual worker regression covers terminal OAuth
failure, durable receipt creation, the public repair helper and a direct queued repair.

The temporary baseline-replay step and artifact step are identical in both existing
test jobs, preserving the unchanged workflow-parity assertion. Their branch condition
makes the deploy push path inactive. Both copies are removed after baseline evidence
has been retained and before final integration; full-suite selection is unchanged.

### One producer owns each deletion dispatch

The AI caller and change notifier now declare owner and participant queue responsibility
independently. Missing capabilities keep the notifier's existing default; invitation-card
updates, participant notifications, commit ordering and Google-origin behavior remain intact.
The participant audience includes every non-declined copy except the owner. The public
composition matrix checks AI, commands/service callers, partial capabilities and an absent
notifier through the real scheduler and worker. It expects one owner job and one job for each
participant copy, rather than accepting duplicate producer jobs.

A caller's explicit captured absence is immutable: the scheduler no longer fills it from
a later mapping. A delete with a known event ID but unknown calendar remains incomplete;
the runtime refuses it before OAuth. A target-free owner delete retains the observed
binding without issuing an external DELETE, even when the current row is still pending.

A first CREATE acknowledgement now stores the actual request calendar and new Google ID
together under the existing revision/binding guard. Historical unknown calendars are not
backfilled. UPDATE acknowledgement preserves the captured calendar after the same guard;
this is not proof of historical mapping ownership or atomic OAuth rebinding.

The earlier candidate-9 description of a second enriched saved-target job is superseded:
when a create completes during the caller's enqueue await, the local cascade preserves
the later observed binding as a separate unresolved record instead of enqueueing a second
DELETE. This observation is derived from the current row and binding guard, not linked to
an acknowledgement receipt; it has no push-failure replay authority. The held-boundary fixture
checks one job per copy, preserved external identity after pruning, refusal by the actual
manual-repair helper, and no extra DELETE. The default-calendar case also checks that the
combined first ID/calendar acknowledgement increments the binding once.

Queue acceptance still does not make event mutation and enqueue atomic; that gap and
automatic compensation for retained late-created copies remain in
[the durable-operation slice](https://github.com/alex-mextner/HyperCalendarBot/issues/1065).
These changes and fixtures are prepared source, not completed CI or production evidence.


## Inactive connections retain deletion obligations

Native10 found that caller ownership could suppress the notifier after the participant scheduler silently
skipped revoked or missing sync. The caller now passes the original deletion context to participant
scheduling. When no notifier exists, the producer captures the target synchronously before checking
delivery eligibility. DELETE preserves that captured target or absence through disabled sync; the
worker's existing connection-unavailable receipt remains unresolved and survives pruning. No external
write or automatic repair is authorized by that receipt. Create/update eligibility is unchanged.

The public composition fixtures cover owner and participant targets with revoked or missing sync, plus
both scheduler-only revoked paths. They assert one queued obligation per copy, no Google call for the
unavailable account, retained original provenance and manual-repair refusal. These fixtures have been
authored but not executed; established CI remains required.

The held-CREATE fixture now expects a null calendar where no calendar was captured. It still asserts
that the later create is retained and cannot supply permission for the earlier DELETE. The queue-add
factory is shared without moving the process-wide BullMQ mock, and the historical-null pull fixture
name now states its deliberate setup.
