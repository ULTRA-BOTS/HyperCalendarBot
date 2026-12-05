# hypercalendarbot: archived Ubuntu worktrees

Private recovery snapshots captured on 2026-12-05. These archival refs do not indicate merge, release or deployment.

Original project: https://github.com/alex-mextner/HyperCalendarBot

## Restore

Each source payload is a standard gzip-compressed POSIX tar. Extract every numbered part into a new empty directory. The worktree directory preserves exact available file bytes, modes and symlink strings. Original Git pointer files remain inert under original-gitfiles; do not activate obsolete absolute paths. The git-metadata and common-metadata directories preserve raw copied state. JSON manifests record the original source identities, all index stages, missing tracked paths, hashes and exact archive members. All index-stage trees are pinned under refs/wip/ubuntu-backup-20261205. Full original history was withheld by native policy and remains in the exact original common Git stores listed in original_history_dependency. Original HEAD values and raw copied metadata are recorded for restoration; original common stores and copied registrations must remain local. This is a safe source/index snapshot, not a complete remotely replicated historical graph.
