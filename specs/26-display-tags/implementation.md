# Implementation plan: display tags

Plan for [spec.md](spec.md). Drafted 2026-12-23. The spec's questions are all answered. Calls made while planning are
under "Decisions made in planning". This is one connected change, so it's built in one pass without subagents.

## Approach

**Stored and display writes are separate steps.** Today `setMediaTagsInTransaction` writes the links and marks rankings
stale. Ranking will read display tags, so only a display change should mark anyone stale. The stored write becomes its
own function, and each caller then updates the display tags in its own way: an edit applies the same change to both
tables, and the sync replaces the display set with Hydrus's.

**The sync planner isn't touched.** `service/hydrusPlanner.ts` and its tests stay as they are. If a task seems to need
a change there, the design has gone wrong.

**Each query names the table it means.** Ranking queries switch to `Media_DisplayTags`. Search and counts use both.
Nothing else reads the new table.

## Tasks

1. **Migration 8** (`repository/schema.ts`), with `CURRENT_VERSION` = 8: create `Media_DisplayTags` and its `tagID`
   index, and copy `Media_Tags` into it. A comment says what the table is and that it's never sent to Hydrus.

2. **Tag repository** (`repository/tags.ts`):
   - `getDisplayTagIDsForMedia`, and `linkDisplayTag` and `unlinkDisplayTag` beside the stored versions.
   - `getDisplayTagNamesByMedia(db, ids)`, for the sync to compare a batch in one read.
   - `moveTagLinks` and `deleteTag` cover both tables.
   - `isImpliedOnly(db, tagID)`: has a display link and no stored link.
   - `resetDisplayTags(db)`: makes the table match `Media_Tags`, and returns the media IDs that changed.
   - `countMediaForTag`, `listNamespaces` and `suggestTags` count distinct media over both tables. In `suggestTags`, the
     links are limited to the matched tags before the `UNION`, so it doesn't build a union of every link.

3. **Media repository** (`repository/media.ts`):
   - `tagTermClause` matches a link in either table. Negation goes around the whole test, not each half.
   - A `DISPLAY_TAGS_COLUMN` beside `TAGS_COLUMN`, in the four queries that build nodes: `getMedia`, `getMediaById`,
     `getMediaRowsByIds` and `getUnmountedMedia`. `getDeletionSnapshots` keeps stored tags only.
   - `deleteMediaTagsForMedia` deletes from both tables. `purgeMediaRows` uses it, so deletes and pruning are covered.

4. **Rank repository** (`repository/rank.ts`): `rankScoreSQL`, `getTagMediaCounts`, `getUserIDsComparingNamespace`,
   `getUserIDsComparingTags`, `getNamespaceTagCounts` and `getEligibleTags` read `Media_DisplayTags`. `MODEL_VERSION`
   doesn't change.

5. **Tag service** (`service/tagService.ts`):
   - `writeStoredTags(db, mediaID, names)`: the link changes from `setMediaTagsInTransaction`, returning the tag IDs
     added and removed. It doesn't mark anyone stale.
   - `setMediaTags` (`PUT /media/:id`) applies the added and removed tags to the display table too, and calls
     `onMediaTagsChanged` if the display tags changed. A stored change still sets `tagsEditedAt`.
   - `setDisplayTagsInTransaction(db, mediaID, names)`: replaces the display set, creates missing `Tags` rows, calls
     `onMediaTagsChanged` only on a change, and returns whether there was one.
   - `renameOrMergeTag` and `removeTag` answer `409` for an implied-only tag. The check goes in these two, not in
     `renameOrMergeInTransaction`, because the namespace rename skips instead.

6. **Namespace rename** (`service/namespaceService.ts`, `service/rankService.ts`):
   - Sort out the implied-only tags before renaming anything, since a merge can change which ones are. Leave them alone
     and count them in `skipped`. If that's all of them, answer `409`.
   - `onNamespaceRenamed` takes whether any were skipped. If so, it copies the `old:` rule to `new:` in place of moving
     it. A user's existing `new:` rule wins, as now.

7. **Sync** (`service/hydrusSync.ts`):
   - A pure `displayNames(meta, services, mimiTags)`: Hydrus's display tags in Mimi's form, plus the stored Mimi tags
     that no synced service has stored. It shares its normalizing with `countDisplayOnly`.
   - In the write step, use `writeStoredTags`, then `setDisplayTagsInTransaction` with the metadata read again after a
     write (`fresh`), or the original metadata if nothing was written. This runs for every linked item, not only those
     whose stored tags changed.
   - `totals.displayTagsChanged` counts items. A dry run compares the current display set with `displayNames` for the
     planned tags, and writes nothing. These items aren't added to `items`, or the first sync would list about 2,400.
   - `syncNewRowsInTransaction` needs no change of its own, so mirrored files are covered.

8. **Disconnecting** (`service/hydrusService.ts`): `deleteConnection` calls `resetDisplayTags` in its transaction, then
   `onMediaTagsChanged` for the media it returns.

9. **Types and nodes:** `displayTags: string[]` on `MediaNode`, after `tags`, and in `toNode`. `displayTagsChanged` on
   `HydrusSyncTotals`. `skipped` on `NamespaceRename`.

10. **Tests:**
    - `fakeHydrus`: add `siblings` to a file's spec, as stored name to display name for each service. They're applied
      before `parents`, which stay as they are.
    - `test/helpers/index.ts` and the tests that write to `Media_Tags` directly also write the display links, or
      ranking tests will see no tags.
    - The cases in the spec's Testing section, plus: a sync that changes stored tags but not display tags marks nobody
      stale, and disconnecting, reconnecting and syncing sends Hydrus nothing.

11. **Docs:** the README's media node, `PUT /media/:id` (with the warning about sending `displayTags` back), search,
    `/tags`, `/namespaces`, ranking and Hydrus sections. Add a line to spec 16's "Paving the way for display tags"
    saying this spec replaces it.

12. **Check and write up:** `npm test` and `npm run build`, then the live check below, then summary.md.

## Order

Tasks 1–5 go first and leave behavior the same, because the tables match until a sync fills the new one. The existing
tests should pass at that point, apart from ones that list tables or compare whole nodes. Then 6–9, with tests written
alongside each task.

## Live check

Steps 1–3 don't write to Hydrus. **Step 4 is a real sync and can, so it waits for the user's go-ahead.**

1. Back up `db/media.sqlite3` with SQLite's backup, since the database is in WAL mode and copying the file alone can
   miss recent writes. Record `GET /rank/agreement`.
2. Start on a copy of the database. Check that the migration copied every link (28,441 on 2026-12-23), and time
   `GET /media`, `sort=rank`, a tag search and `GET /tags?search=` against the current code.
3. Dry run. `displayTagsChanged` should be about 2,400. Any Hydrus writes listed should be ordinary pending edits.
   None should be an implied tag.
4. Real sync. Check a few items against Hydrus, including one stored as `breasts` and one that implies
   `series:street fighter`. Then sync again: no Hydrus writes and `displayTagsChanged: 0`.
5. Add a tag that has a parent to one item, sync, and check that the parent shows after that sync. This is the spec's
   question about Hydrus's metadata lagging. If it does lag, note it in summary.md and the README.
6. Record `GET /rank/agreement` again, and check whether the `type:comic panel` rule still matches a display tag.

## Risks

- **Slower reads.** Tag search checks two tables, and every node has a second tag list. Both lookups are indexed, and
  step 2 of the live check measures them.
- **A stored write that forgets the display table.** Only `writeStoredTags`, `moveTagLinks`, `deleteTag` and
  `deleteMediaTagsForMedia` may write to `Media_Tags`. A test checks that the tables match after a run of edits,
  renames, merges and deletes with no Hydrus connection.
- **Rankings shift after the first sync.** That's the point of the change, and comparisons are kept. The backup and
  the two agreement readings make it possible to judge, or undo.

## Decisions made in planning

- **A. Namespace renames that skip tags copy the rank tag rule.** The spec now says so.
- **B. A change to stored tags alone doesn't rebuild rankings**, because ranking no longer reads them.
- **C. Items whose only change is their display tags aren't listed in the sync report**, only counted.
- **D. The `409` check covers the tag being renamed, not the new name.** Merging a stored tag into an implied-only one is
  fine: the item then stores that tag.
