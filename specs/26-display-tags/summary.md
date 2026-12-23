# Summary: display tags

Implements [spec.md](spec.md) following [implementation.md](implementation.md). Built 2026-12-23.
The first real sync ran the same day.

## What was built

- **Migration 8** adds `Media_DisplayTags`, filled from the stored tags.
- **The sync** fills it from Hydrus's display tags for every linked item, and reports `totals.displayTagsChanged`. The tag
  rules in `service/hydrusPlanner.ts` didn't change.
- **Edits** change stored and display tags together. Only a display change marks rankings stale.
- **Search, suggestions and counts** match either set. **Ranking** reads display tags only.
- **Media nodes** have `displayTags` beside `tags`.
- **Implied-only tags** can't be renamed or deleted (`409`), and a namespace rename skips them, counts them in `skipped`
  and keeps the old rank rule.
- **Removing the connection** resets display tags to the stored ones.

## Tests

1,364 pass: the 1,352 from before, some with updated response shapes, and 12 new ones. The new ones are mostly in
`test/integration/displayTags.test.ts`, including the spec's worked example from start to finish.

## Preview on a copy of the live library

A full sync ran against a copy of the database and the real Hydrus, with every Hydrus write call blocked or skipped.

- Display tags changed on 2,447 items, 5 of them new mirrored files. A second sync changed none.
- All 2,830 items matched Hydrus's display tags exactly.
- No tag changes were pending for Hydrus. The only pending write is an ordinary reaction: a like on media 1518.
- `series:street fighter` went from 44 items to 145, and `boobs` from 500 to 1,240. `breasts` still finds its items.
- The `type:comic panel` rule still matches the same 65 items.

**Speed** (median of 15 runs, service level; old code before, new code after the sync):

| | Before | After |
| --- | --- | --- |
| Page of 100 | 3.2 ms | 3.4 ms |
| `sort=rank` | 122 ms | 137 ms |
| One-tag search | 2.5–4.3 ms | 6.3–7.3 ms |
| Suggestions for `s` | 14 ms | 41 ms |

**Ranking agreement** (`GET /rank/agreement` correlation, 2,738 rated items):

| Ranking input | Correlation |
| --- | --- |
| Stored tags, as before | 0.217 |
| Display tags, as built | 0.204 |
| Stored plus added tags, with siblings not replaced | 0.194 |
| Display tags, without added tags on items where no sibling replaced anything | 0.222 |

Display tags as built agree slightly less with the user's ratings than stored tags did. The last row suggests that
parents cause the drop and siblings don't. It's only a rough split, because Hydrus's file metadata doesn't say which
rule added a tag. These are small differences on one library, so they're a reason to look closer, not proof.

## Bugs found and fixed

None in existing code. Planning found a gap in the spec: a namespace rename would have moved the rank rule away from
implied tags left in the old namespace, which could have put excluded tags into the rankings.

## The first real sync

Run on the live database after a backup (`db/media-pre-display-tags.sqlite3`) and a dry run. It matched the preview:

- Display tags changed on 2,447 items, including 5 new mirrored files. The library now has 28,480 stored tag links and
  33,169 display ones.
- Hydrus got one write, the pending like on media 1518. No tags were written.
- A second sync changed nothing on either side.
- Ranking agreement went from 0.217 to 0.204, as in the preview. All 1,236 comparisons were kept.

It ran from a script, not the server, so thumbnails for the 5 new files are made when the server next starts.

## Still open

- **Whether Hydrus's metadata shows a new tag's siblings and parents straight after the tag is added.** No tag has been
  pushed yet, so this is untested. If it lags, those items are right after the next sync.
- **Whether to discount parents in ranking**, given the agreement figures above.
