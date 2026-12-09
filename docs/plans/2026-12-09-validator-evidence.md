# Preserve validator evidence (GH-1011, PR 1016)

## Cause and scope

The production calendar read succeeds, but the answer validator receives each result
cut to 600 characters, with all results cut again at 2400 characters. On 9 December
2026, two read-only calendar queries on revision `2ae11abf` ended as `unverified`
because the validator could not see the final event fields. Telegram delivery and
calendar image rendering succeeded. A restart cannot correct this source defect.

Reuse PR 1016 and its existing ordinary-day regression coverage. Keep omission
markers within their allocated budget; when individual markers cannot fit, show
one explicit bounded notice for the omitted result set. Never show a fragment of a
line: when a whole line cannot fit, omit it and the following lines, with their exact
count. The bounded marker and oversized-single-line regressions fail before their
respective guards and pass with them.

Include the exact repository-transfer prerequisite from PR 1081, commit
`a4d8c1410335a962d67159f81f7d79b7daa5fe13`, through a normal merge for one combined
release. The primary task is GH-1011, related to GH-1080. Calendar writes, provider
selection and validator enforcement are outside this change.

## Ordered work

1. Preserve prompt boundaries and forged-marker neutralization. Keep stored calendar
   text untrusted, keep truncation explicit, and retain independent security review.
2. Share the 12000-character evidence budget fairly, keep ordinary day reads whole,
   and cut oversized outputs at line boundaries with visible omission markers.
3. Confirm the ordinary eight-event regression fails on the deployed implementation
   and passes with the candidate. Run the complete suite, including prompt-safety
   cases, only in established CI for the final pull-request head.
4. Complete native independent review, server static checks and Stage QA. Merge with
   `HYPERCAL_HOSTED_ONLY=1 gh ship 1016 --task '#1011'` after every required gate passes.
5. Verify the deployed revision and repeat a read-only day query in the existing
   private bot test chat. Require a normal validated final answer, its actual Telegram
   delivery and the separate image delivery result. Record failures separately;
   an HTTP readiness response alone does not establish recovery.

## Limits and follow-up

The larger bounded evidence block may increase validator latency; record the live
query duration without treating one sample as a percentile. Multiline descriptions
remain lines rather than structured events. Record actionable review findings in the
existing issue tracker. Using one whole-line cut also removes repeated-truncation
omission counts; adjacent low-priority limits remain tracked by GH-1084. Unrelated
knip findings remain tracked by GH-564.
