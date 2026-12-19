# Progress: Tag namespaces

Implementing `implementation.md`. Every task was handled by the main session (Claude Opus 5.5, `claude-opus-5-5`), with
no subagents. Times are wall-clock, taken from timestamps during the session. Token counts are **estimates**: the
session can't read its own token usage, so each is a rough figure for the context read and output written for that task.

Baseline before task 1 (2026-12-18 22:14): type check clean, 1,236 tests passing.

| # | Task | Model | Status | Time | Tokens (est.) |
| --- | --- | --- | --- | --- | --- |
| 1 | Name rules | Opus 5.5 | Done | 5 min | ~25k |
| 2 | Migration 6 and the tag repository | Opus 5.5 | Done | 2 min | ~20k |
| 3 | Search terms | Opus 5.5 | Done | 2 min | ~20k |
| 4 | Saved searches | Opus 5.5 | Done | 1 min | ~15k |
| 5 | Listing | Opus 5.5 | Done | 1 min | ~10k |
| 6 | Namespace rename | Opus 5.5 | Done | 1 min | ~15k |
| 7 | Rank exclusions | Opus 5.5 | Done | 1 min | ~8k |
| 8 | Worked example | Opus 5.5 | Done | 1 min | ~8k |
| 9 | Live check | Opus 5.5 | Done | < 1 min | ~6k |
| 10 | Docs | Opus 5.5 | Done | 2 min | ~12k |
| | **Total** | | | **~15 min** (22:14–22:29) | **~140k** |

Final state (22:29): `npm run build` clean, 1,293 tests passing (57 new).

## Notes

- **Task 1.** `setMediaTags` accepts a name the new rules refuse if that tag **already exists**, instead of refusing
  the whole request as the plan's risk note expected. The check runs inside the transaction, so a refused new name rolls
  back any tags made earlier in the same request. Updated one existing test: `parseTagQuery` now gives
  `series:helltaker` for `Series:  Helltaker`, which is the new colon rule working as intended.
- **Task 2.** Migration 6 normalizes exclusion patterns on their own, not only those that match a renamed tag, so a
  namespace pattern like `creator :` is fixed too. `PRAGMA table_info` hides generated columns, so the schema test uses
  `table_xinfo`.
- **Task 3.** `*:` (an empty subtag wildcard) slipped through the first version of `parseTagTerm`. It's now a `400`.
  Added a rank-matchup test with `meta:*`.
- **Task 5/6.** Done together: the namespace service holds both. The rank side of a namespace rename is a new hook,
  `onNamespaceRenamed` in `rankService.ts`. The rollback test uses a SQLite trigger to fail one rename partway.
- **Task 9.** The live database was snapshotted with `VACUUM INTO` from a read-only connection, so it wasn't written to.
  The copy was deleted afterwards. The spec's worked example was wrong: `artist` → `creator` merges all **seven** tags,
  because `creator:owler` exists too. The spec was corrected.
