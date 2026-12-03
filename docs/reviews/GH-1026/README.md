# Calendar rendering evidence — GH-1026

This evidence covers the current-week presentation and the requested placement of event details inside calendar cards.

The rendering harness uses synthetic events, the production processRenderJob entry point, and a fixed clock of 2026-11-21 12:00 UTC in Europe/Belgrade. It does not create calendar events or send Telegram messages.

## Images

| Artifact | Purpose |
|---|---|
| before.png | Fresh pre-layout baseline rendered from tree aaaa7f8c2dd0a9e7f8160dca02c7dd3f4d244a4b with identical main-fixture inputs. |
| after.png | Updated week with readable past states, highlighted new events and details inside cards. |
| dense-week.png | Text and compact indicator modes under different daily event counts. |
| day.png | Short, long, overlapping and all-day events, including a long title without metadata. |
| month.png | Days with different event counts and the existing overflow indicator. |

Before and after use identical occurrence records, including descriptions and invitation metadata, and the same fixed clock, timezone, locale, week start and highlighted event IDs. The supplementary images use separate scenarios for the revised card layout. Files ending in -detail.png are exact pixel crops of the corresponding complete image; crops.json records source hashes and crop coordinates. No content is redrawn or rescaled.

## What to inspect

Day, week and month images must have no appended event-detail list. Descriptions, locations and authorized invitation information belong to their corresponding cards. Spacious cards use text; smaller cards use compact indicators when they fit. Titles and times retain priority. Long text may be clamped, while visible icons and counts must remain whole.

Known-empty invitation summaries must not create placeholders. Legacy status text without a summary must not acquire invented participant counts.

The render-proof.ts and adaptive-layout-proof.ts harnesses define the scenarios. JSON receipts and manifest.json record inputs, measurements, source hashes and image hashes.

These images address visual acceptance criteria 4 and 6. They do not establish delivery, pin lifecycle, access control, full CI, review approval or deployment health; those require their separate verification records.

The earlier visual review failed the supporting-image legibility and mismatched-input comparison. This revision enlarges metadata and indicators, fully wraps a plain all-day heading and shrinks empty month rows. The retained failed review remains historical evidence; renderer receipts do not imply review approval.
