# Architecture follow-up integration — 2026-12-04

Execution: [bounded integration #1064](https://github.com/alex-mextner/HyperCalendarBot/issues/1064).

Tracking: [architecture implementation #1062](https://github.com/alex-mextner/HyperCalendarBot/issues/1062), [Telegram lifecycle #233](https://github.com/alex-mextner/HyperCalendarBot/issues/233), [durable operations #274](https://github.com/alex-mextner/HyperCalendarBot/issues/274).

## Scope and provenance

Integrate the additive behavior of the following committed work into the reviewed #1054 base `60b853c9a678b93d4fe1163c5ea847aab9ba4fdb`. Original branches and commits remain intact. The source branch is `fix/architecture-followups-20261204`; its reserved application version is **0.3.14**, following #692's 0.3.13.

| Order | Original change | Exact source commit | Integration responsibility |
|---|---|---|---|
| 1 | [PR #1002](https://github.com/alex-mextner/HyperCalendarBot/pull/1002), [task #998](https://github.com/alex-mextner/HyperCalendarBot/issues/998) | `8ea6b935b32c765d9acc03813f15d41cbe69996e` | A finished run with clean writes returns a factual receipt when validation rejects the prose. Interrupted retries remain interrupted; titles, all-day dates and delegated calendars stay accurate. |
| 2 | [PR #1016](https://github.com/alex-mextner/HyperCalendarBot/pull/1016), [task #1011](https://github.com/alex-mextner/HyperCalendarBot/issues/1011) | `8925976ea106c2a225c6d21355ab34262986b01f` | Fair bounded validator evidence and explicit truncation markers. Preserve newer historical-turn evidence and typed invitation receipts. |
| 3 | [PR #997](https://github.com/alex-mextner/HyperCalendarBot/pull/997), [task #1005](https://github.com/alex-mextner/HyperCalendarBot/issues/1005) | `c28621e852030c947091e1e60a9165bf0bfe3ff6` | Own-session recipient lookup, account serialization, cancellation, pinned recipient identity, private reconnect actions and typed picker receipts. #997 supersedes #994; do not apply #994 again. |
| 4 | Current audit finding under #233/#274 | This integration | Post-connect messages report observed invitation creation and delivery stages, never an invented sent count. Preserve the existing deadline and private recipient routing. |

The three source changes were applied as exact patches and reconciled additively against the current files. Their original commit IDs identify provenance; those heads are not ancestors of this branch. Original branches and unrelated foreign worktree edits remain intact. The eventual reviewed quota/account-notice and README commit from #1054 must be merged normally before publication. Final release acceptance must also normally merge the released main carrying #692, resolve overlaps and validate the resulting exact head. A draft check on the earlier base is not final release readiness. That normal merge also brings in the five Stage replay cases owned by #1052; this branch does not introduce a second copy of them. Inspect actual commit messages and PR closing references before publication so bounded integration cannot automatically close the unfinished #233, #274 or #1062 scope.

## Required boundaries

1. Keep #1054's interactive TypeScript/Python auth-frame protocol, reserved live-auth ownership, timeout/cancel cleanup and old-session expiry CAS. A wrong 2FA password remains a recoverable frame, not a process-exit failure.
2. Keep previous-turn write evidence, its validator rules and the cacheable system-message prefix. Explanation or picker continuation may not replay a mutation.
3. Keep every tool result's identity and provenance outside user-written prose. A Telegram API acknowledgement establishes transport acceptance; it does not establish that a person read the invitation.
4. Preserve a successful send when cancellation or bookkeeping failure follows the external acknowledgement. A lost or uncertain acknowledgement must not trigger an automatic resend or identity fallback.
5. Serialize operations only for the relevant account. Read-only lookup may be cancelled; a completed external send stays completed. No service account gains message-sending permissions.
6. Post-connect replies count only observed stages. A returned creation refusal is known not-created. An exception after the repository INSERT is creation-unknown while delivery has not started; it must not be counted as rejected or sent. A created row, started delivery, transport acknowledgement, reconnect/error and unknown delivery remain distinct. The handoff is not durable until #274; do not describe it as outbox delivery.
7. Keep the existing application deadline and private routing for owner-specific reconnect or delivery details. Do not add another sender fallback.

## Ordered implementation

- [x] Apply #1002 behavior while preserving the current previous-turn validation arguments.
- [x] Apply #1016 bounded evidence and guard every generated boundary, including `previous_turn` and `invitation_delivery_receipts`.
- [x] Apply #997 additively, reconciling session bridge, agent state, validator and scene changes with the preceding fixes.
- [x] Correct receipt semantics to distinguish Telegram acceptance from human reading; repair post-connect counts with the same receipt contract.
- [x] Update version to 0.3.14 without changing dependency resolution or introducing a migration.
- [ ] Perform independent source reviews and server-run static checks; address findings before publication.
- [ ] Merge the reviewed quota/docs commit normally; publish an initial draft without Stage until the release coordinator authorizes the next exact-head gates. Before final acceptance, merge the released main carrying #692 and recheck the composed head.

Source checkboxes above describe implementation only; release and issue acceptance remain pending. Initial server-run lint and TypeScript and a standalone source review passed on the first composed tree. The independent deep board then found concrete boundary defects. The correction batch below changes that tree, so those earlier checks are historical; fresh static checks, source review and exact-head CI are required.

## Corrections from independent source review

- A fresh numeric profile that changed or removed its username rejects a stale username lookup; an explicitly selected numeric recipient remains available.
- Invitation receipts distinguish known creation refusal, creation-unknown after a possible INSERT, created-but-not-started delivery and unknown transport acknowledgement. Cancellation never turns an observed acknowledgement into failure or automatically replays an uncertain operation.
- Expiry before the first corrective model round does not relabel already completed clean writes as interrupted. An actually started corrective round still follows the interruption rules.
- Agenda sharing uses the captured request clock, including when delivery crosses a local date boundary.
- Failure to acknowledge a callback query does not silently cancel an already authorized personal send. Actor, private chat, event owner, cancellation and exact message/flow ownership remain required.
- Regression fixtures use the current validator evidence cap, typed repository capabilities and the migrated database schema.

A second complete independent board and standalone review then identified additional concrete corrections:

- Preserve exact raw Telegram handle-resolution evidence separately from the main username. Active secondary aliases are valid; inactive aliases are not. Both personal and service handle lookup use raw `contacts.ResolveUsername`, while numeric inspection uses raw `users.GetUsers` and cannot inherit stale handle evidence. The service's explicit ten-minute cache remains a cache, not a fresh observation.
- An observed fatal credential result updates only that checked credential by compare-and-swap before cancellation propagates. A cancelled request sends no reconnect notice from that stale flow and cannot expire a replacement credential.
- Reminder results no longer claim that a new invitation was created. Prompt descriptions follow the actual recipient-confirmation or connection-required result instead of promising an automatic picker in every case.
- Stale-flow fixtures enter the actual matching scene step. Senderless delivery expects not-started, database fixtures close, cancellation is injected after real recipient resolution, and unsupported-date assertions use a genuinely different day.
- The receipt outcome type and runtime allowlist now share one definition; the invitation validator fixture shares its actual response helper.

The numeric owner mismatch remains fail-closed. Accepting a differently owned Telegram session as active would weaken the existing identity guarantee; [#1066](https://github.com/alex-mextner/HyperCalendarBot/issues/1066) owns authenticated numeric identity attestation before saving and persistence ownership through cancellation/replacement. The optional private reconnect button and final command text can still duplicate guidance; request-owned notice delivery/deduplication remains an explicit #233 follow-up, without adding an uncertain-message replay. Runtime log retention also remains under #233.

These are authored source and regression changes. No local lifecycle or adversarial tests were executed. Read-only inspection of the installed pyrofork 2.3.69 storage implementation confirmed ordinary SQLite storage with an auth-key column. New temporary sessions now reserve an exclusive 0700 directory; copied session files retain exclusive 0600 creation. The Python command also uses an owner-only umask for freshly created auth databases and SQLite sidecars, restoring the previous mask when the command finishes. Cleanup unlinks only the owned database and its known SQLite sidecars, never follows sidecar symlinks and never recursively removes unknown files. The real child-cancellation regression checks reaping before this cleanup. Required private command logs remain enabled; inability to create one returns a sanitized failure before contacting Telegram. Runtime log retention and the broader #233 auth wait, persistence ownership and restart cleanup remain open.

## Acceptance evidence

Meaningful regression cases run in the established CI or authorized RunPod only; old PR passes are provenance, not acceptance of the composed source. Full, adversarial, mutation and race suites do not run manually on local/SSH/server hosts. Non-test install/lint/TypeScript checks use server-run. The review and eventual CI report must record the exact resulting commit.

- Finished clean writes plus rejected/unavailable prose yield an accurate receipt; budget/round/stop interruptions retain partial-execution language.
- Receipt titles cannot break Telegram markup; all-day dates and another owner's calendar remain accurate.
- Multi-result evidence keeps small results, marks whole-line versus character truncation distinctly, bounds work and neutralizes generated block delimiters.
- Own-session lookup works without the service tier, pins numeric recipient identity, and cannot consume another account's credentials.
- Reconnect/logout and cancellation races preserve the current session and successful transport acknowledgement. A failed notification-log write cannot turn a sent message into a failed send.
- Picker continuation remains read-only through initial, fallback and validation-retry calls; cancellation retains completed receipts and marks unstarted work as not applied.
- Post-connect all-creation-failed, throw-after-INSERT and partial-delivery cases never claim that all invitations were sent. Creation-unknown plus delivery-not-started stays separate from unknown transport acknowledgement; neither triggers automatic replay.
- Existing #1054 2FA retry, stale-session CAS, previous-turn evidence and cache-prefix regressions stay covered in the composed CI run.

## Explicit remaining architecture work

#274 owns durable operation IDs, atomic mutation/result/outbox writes, bounded leases, replay and restart cut points. #233 still owns final auth-persistence attempt ownership and the full reconnect lifecycle. Process-local account serialization is not a durable cross-process lock. This change does not finish strict sender policy, durable Telegram unknown-outcome resolution, Google OAuth attempt ownership or the entire architecture umbrella. No acceptance criterion closes merely because the source has been integrated.

## Follow-up from the candidate 5 source review

The model receives the tool's output or error and `agentHint`; internal invitation effect labels are not part of that message. Delivery guidance therefore uses those visible facts, including the recorded picker continuation, without giving the word `failed` a global meaning across different receipt contracts. The not-started reminder path now supplies its explicit no-sent/no-queued hint. A CI-only English/Russian boundary fixture runs the real resend handler, serializes the result with `toolResultContent`, and checks the rendered instruction against the actual visible evidence. It also verifies that the invitation stays pending, no message starts and the write ledger stays not applied.

The prior native board completed with this finding; its successful process exit was not source approval. The correction needs its own normal static and source-review gates, followed by exact-head hosted CI and the already required normal integration of released dependencies. No test was executed while authoring this change. The additional structural and reminder-history follow-ups remain separate; this narrow change does not complete #233 or #274.
