# hypercalendarbot: archived Odroid worktrees

Private recovery snapshots captured on 2026-12-05. Archival refs do not indicate merge, release, or deployment.

Original project: https://github.com/alex-mextner/HyperCalendarBot

## Restore

Each `sources/<id>/payload/source-NNN.tar.gz` is a standard gzip-compressed POSIX tar. Extract all numbered parts into a new empty directory. `worktree/` contains the exact available noncredential working files, symlinks and modes. `original-gitfiles/` contains inert original Git pointer bytes; do not activate old absolute pointers. `git-metadata/` contains available raw copied worktree metadata. The JSON manifest records all index stages, deletions, source identities and hashes.

Opaque credential/local-data files are excluded from Git and, where applicable, retained separately by same-filesystem atomic rename. Any generated-directory exclusion or originally missing Git metadata is explicit in the source manifest. Original history remains in the protected original common Git stores listed in each manifest. Every available non-Gitlink index stage is recoverable from exact archive file/symlink bytes through `index_recovery`; raw index/flags are archived. No original historical Git objects are uploaded by this snapshot.

| Source | Original branch | Original HEAD |
|---|---|---|
| [36ccc23682a1](sources/36ccc23682a1/manifest.json) | `codex/offline-call-preflight` | `988a1c0b0f8948e1084bf9ed18955d1f493823be` |

## Retained history dependency

This is a current-source/index recovery archive with a local historical dependency. The original common Git stores remain untouched outside the worktree deletion scope. Historical secret findings were not suppressed or uploaded.
