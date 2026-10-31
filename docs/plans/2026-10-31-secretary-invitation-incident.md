# Secretary invitation incident closeout — 2026-10-31

Scope: one private conversation in which a write-secretary asked the bot to create an event in the owner's calendar and invite named people. Evidence came from the per-chat AI debug log and the Docker log (procedure: AGENTS.md "Analyzing a problem", `docs/reference/deploy-runbook.md` Diagnostics). No private messages, names, titles or ids are recorded here or in the linked issues.

## Root causes

1. **ask_user never reached the user (#908).** A 45-character Russian option is 87 bytes in `ai_btn:<text>`; Telegram refuses `callback_data` over 64 bytes (`BUTTON_DATA_INVALID`), so the whole question failed to send and the model got an error it could not act on.
2. **A write-secretary could not invite for the owner's events (#909).** `send_invitation` had no `owner_id`, so a secretary could not address an event in the owner's calendar. Recipient identity is unchanged in principle: invented ids are still refused by the existing verification; the change only treats the requester's own id as verified and adjusts the rejection hints for delegated calendars.
3. **The receipt after the partly failed run was unreadable (#526).** The turn-finish guard replaced the model's text with the `Попытка N` attempt ledger, so the user could not tell what was actually done.

## Priority and work

| Priority | Class | Work | Acceptance gate |
| --- | --- | --- | --- |
| P0 | Authorization / identity: invitations for another owner's events, invented recipient ids | #909: `fix(sharing): a write-secretary can invite, resend, cancel and read the roster for the owner's events (owner_id)` | Secretary access checked against the owner for the owner's own personal events only; existing recipient verification unchanged; owner/secretary denial paths unchanged. |
| P1 | Reliability: a question that cannot be delivered | #908: `fix(ai): ask_user options longer than Telegram's 64-byte callback_data are delivered through ai_opt index buttons` | Any option up to the cap is delivered and answered verbatim, once; over the cap the model is told to shorten it. |
| P1 | Truthful results: receipt after a partly failed turn | #526: `fix(ai): a partly failed turn gets a readable receipt instead of the 'Попытка N' ledger` | Event names shown instead of the ledger; unknown delivery is not reported as delivered. |
| P1 | Debugging procedure | `docs(agents): read production logs first when analyzing a problem`, revised in the review round below | Bounded capture of chat logs, delivery records beside warnings, anonymized excerpts only. |
| P2 | Deferred | #910 reason class of a rejected invitation; #911 stale not-deleted line after a retried delete/update with `owner_id`; #912 chat-logging stores an ask_user answer as a turn before the handler decides; #913 verify Telegram returns 200+ character labels whole and the unreadable-keyboard alert wording; #914 the 100-button and 10 KB caps are conservative; #915 `get_invitation_status` for secretaries is narrowed to the owner's own events | Each keeps its own issue, tests and next action; none is closed by this incident's commits. |

## Review findings fixed in the pre-commit review round (2026-10-31)

- ask_user: an option of any length became `ai_opt:<index>`, and the acknowledgement edit (`question + ✅ answer`) then failed past 4096 characters with the failure swallowed, so a second tap was not seen as answered and the AI got two continuations. Fixed at the source (options over 200 characters are rejected with `ASK_USER_INVALID_INPUT` telling the model to shorten them) and in the tap handler (answer-only fallback, answers shortened to one bounded line, the answered message remembered in memory so a failed edit or two racing taps reach the AI once). Regression tests: `test/services/ai/tool-handlers/ask-user.test.ts`, `test/bot/handlers/ai-button-answers.test.ts`.
- Secretary invitations (#909): delegated paths looked the event up with `getEvent`, which also returns events visible through group membership, so a secretary could act on a group event the owner does not organise. They now use an owner-only personal-event lookup. Write access is re-checked after the awaited recipient lookup (a revoked secretary can no longer send or resend), and the event is re-read after the lookup so the card shows current details. **Behaviour change:** a secretary can no longer act on group-owned events, only on the owner's personal events. Tests: `test/services/ai/tool-handlers/sharing-secretary-invitation-scope.test.ts`.
- Receipt (#526): a parseable non-ISO `start_at` from a rejected create threw `RangeError` while rendering the receipt; the create identity lacked calendar scope and recurrence, so a failed group or recurring create was folded behind a personal success; markup in event titles and names could break the delivered message. The receipt now never throws on such input, keeps those creates apart and neutralises markup in names. Tests: `test/services/ai/write-receipt.test.ts`, `test/services/ai/write-outcomes.test.ts`.
- AGENTS.md log procedure: no private chat id (use `<chatId>`), no whole-log `cat` (copy to a 0600 temp file, read ranges, delete), docker filter also shows level-30 delivery records (FINAL is recorded before delivery), anonymized excerpts only; the runbook commands changed to match.

## Completion

Record the exact merged commit, server full suite, typecheck and lint, independent review, the normal `gh ship` result and the deployed image revision as separate statuses in #908, #909 and #526. A conversation-level acceptance run (secretary invites a named person; a long-option question is answered once) is a separate, authorized live test. Do not close #910–#915 with these commits.
