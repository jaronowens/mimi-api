*Drafted by Claude (2026-12-23) from a conversation with the user. Picks up the display tags that
[spec 16](../16-hydrus-integration/spec.md) left for later, but replaces the approach in its "Paving the way for
display tags". Every question is answered. The decisions are at the end.*

Hydrus keeps two versions of a file's tags. **Stored** tags are what was actually added. **Display** tags are what Hydrus
shows after applying its siblings (one tag replaces another) and parents (one tag implies another). Mimi syncs only
stored tags, so a Street Fighter character's image can't be found by `series:street fighter` unless someone added that
tag by hand, and `breasts` and `boobs` are ranked as two different tags.

A read-only check of the live library (2026-12-23) shows how much that leaves out:

| | |
| --- | --- |
| Media in Mimi, all known to Hydrus | 2,825 |
| Media with at least one display tag that isn't stored | 2,434 |
| Those missing tags, across all media | 6,051 (83 distinct names, 3 of them new to Mimi) |
| Stored tags Hydrus replaces with a sibling | 1,362, on 833 media |
| Compared media with a missing display tag | 1,053 of 1,164 |

## Core model

**Stored tags are what you edit and sync. Display tags are what you see and rank by.**

- **`Media_Tags` stays the stored tags.** Edits write to it, and the sync compares it with Hydrus. The sync's tag rules
  don't change.
- **`Media_DisplayTags` is new and derived.** It holds each item's complete set of display tags, not only the
  differences. The sync fills it from what Hydrus reports. Nothing in it is ever sent to Hydrus.

**Why not put display tags in `Media_Tags`,** as spec 16 planned? That plan covered parents, which add tags, but not
siblings, which replace them:

- Adding only the missing tags would leave `breasts` and `boobs` on the same item. Removing `breasts` would look like
  an edit made in Mimi, and the sync would delete it from Hydrus.
- An implied tag in `Media_Tags` looks like one the user added. The sync would need the record to tell them apart, and
  removing the connection deletes the record. After reconnecting, every implied tag would be pushed to Hydrus.
- Renaming an implied tag would push the new name to Hydrus as a stored tag on every item that has it.

With a separate table, a mistake shows a wrong tag in Mimi until the next sync. It can't write to Hydrus.

**The table doesn't know who applied the rules.** It holds results, not siblings or parents. If Mimi ever gets its own
sibling and parent rules, they can fill the same table, and nothing that reads it changes. If display tags turn out to
be a bad idea, dropping the table loses nothing.

**Which table each feature reads:**

| Feature | Reads |
| --- | --- |
| Editing tags, the Hydrus sync, deleted-media snapshots | stored |
| Ranking: affinities, rank scores, matchmaking, per-kind tag counts | display |
| Tag search, saved searches, suggestions, tag and namespace counts | either (an item matches if the tag is in either set) |
| Media responses | both, as separate fields |

Search uses either set so that nothing that matches today stops matching. An item stored as `breasts` is found by both
`breasts` and `boobs`. Ranking uses display only, so siblings count as one tag.

## Data and schema

One migration:

```sql
CREATE TABLE Media_DisplayTags (
    mediaID INTEGER NOT NULL REFERENCES Media(id),
    tagID INTEGER NOT NULL REFERENCES Tags(id),
    PRIMARY KEY (mediaID, tagID));
CREATE INDEX idx_media_displaytags_tagID ON Media_DisplayTags(tagID);
INSERT INTO Media_DisplayTags (mediaID, tagID) SELECT mediaID, tagID FROM Media_Tags;
```

Copying the stored tags means nothing changes until the first sync. Without a Hydrus connection, the two tables always
match.

Display tags use the same `Tags` rows as stored ones. A name Mimi has never seen gets a new row, so it's listed in
`GET /tags`.

## Filling the table

**At a sync,** each linked item's display tags become:

1. Hydrus's display tags from every synced tag service, in Mimi's normalized form. Names Mimi can't hold are left out.
2. Plus any of the item's stored tags in Mimi that no synced service has stored. Normally there are none, because the
   sync has just pushed them.

This uses the metadata the sync already reads. For an item the sync wrote to, it uses the metadata read again after the
write. Mirrored files (spec 19) go through the same code, so a new loaned item gets its display tags in its first sync.

An item whose display tags change marks the users who compared it stale, as a stored tag change does now. An item
whose display tags don't change is left alone, so repeated syncs don't cause rebuilds.

**When an item's tags are edited in Mimi,** Mimi can't work out siblings and parents by itself. The same change is
applied to both tables: a tag added is added to both, and a tag removed is removed from both. The rest of the display
tags stay as they were until the next sync corrects them (question 2).

**When the connection goes away,** nothing can correct the table any more, so `DELETE /hydrus` resets every item's
display tags to its stored tags and marks the affected users stale (question 4).

**Everything else:**

- **File gone from Hydrus:** the sync skips the item, as now, and its display tags stay as they were.
- **Tag service removed from the connection:** the next sync rebuilds the display tags without it.
- **Siblings or parents changed in Hydrus:** the next full sync picks it up, since every sync reads every item.
- **Media deleted or pruned:** its display tags are deleted too. Display tags never protect a loaned item from pruning.
- **Two services that disagree:** siblings can apply to one service and not another. The result is the union, so an
  item can show both names.

## Renaming, merging and deleting tags

Both tables refer to tags by ID, so a rename reaches both, and a merge or delete updates the links in both. Only stored
tags lead to changes in Hydrus, so a rename never pushes a tag that was only implied.

An implied tag can't really be changed from Mimi, because the next sync brings it back. So for a tag that some items
display but no item has stored:

- `PUT /tags/:tagName` and `DELETE /tags/:tagName` answer `409`, explaining that the tag comes from Hydrus's siblings
  or parents (question 5).
- `PUT /namespaces/:namespace` leaves those tags alone and reports how many in a new `skipped` count. If every tag in
  the namespace is one of these, it answers `409`. When any are skipped, a user's `old:` rank tag rule is kept as well
  as copied to `new:`, so the tags left behind keep their kind. Otherwise, renaming an excluded namespace would let its
  implied tags into the rankings. Saved-search terms follow the rename, as now.

A tag that's stored on some items and implied on others can be renamed or deleted. Its implied links come back under
the old name at the next sync. Tags with no links at all behave as they do now.

## Routes

- **Media nodes** gain `displayTags`, sorted by name, wherever they have `tags`. `tags` still means stored tags, so a
  client that reads `tags`, changes it and sends it back stays correct. Clients should show `displayTags` and edit
  `tags` (question 1).
- **`PUT /media/:id`** still replaces the stored tags. A client that sends `displayTags` back would store every implied
  tag and push them all to Hydrus. The README warns about this.
- **`GET /media?tags=`** and saved searches match either set. A negated term leaves out an item that has the tag in
  either set. `creator:*` and `*:owler` work the same way.
- **`GET /tags?search=`, `GET /tags/:tagName` and `GET /namespaces`** count each item once if it has the tag in either
  set. Suggestion counts therefore still match what `GET /media` returns.
- **`GET /rank/tags` and `GET /rank/tag-kinds`** cover display tags only. A stored tag that's always replaced by a
  sibling no longer appears.
- **`GET /hydrus/sync`**: `totals` gains `displayTagsChanged`, the number of items whose display tags changed. A dry
  run estimates it from the tags Hydrus has now, so it leaves out the effect of tags the real sync would push.
  `displayOnlyTags` stays.

## Ranking

Display tags change the input to ranking, not the model:

- Siblings become one tag. What `breasts` and `boobs` learned separately is learned together.
- A tag implied by a parent counts like any other. It gets an affinity, and it counts in the item's mean.

A parent and child often appear together, so they share credit for the same signal, and broad parents pull an item's
mean toward the average. Hydrus's file metadata doesn't say which tag implied which, so Mimi can't discount one for the
other. This spec accepts that and measures the effect (question 3).

**Rank tag rules match display names.** An exact-name rule for a tag that a sibling replaces stops applying. The one
exact rule in the live data, `type:comic panel`, should be checked after the first sync. Namespace rules cover implied
tags too: `source:collection`, the most common missing display tag (1,378 items), stays out of ranking because
`source:` is already excluded.

`MODEL_VERSION` doesn't change. The migration changes no input, and the first sync marks the affected users stale.
Stored comparisons are kept and replayed.

## Worked example

An image is stored in Hydrus as `character:cammy white` and `breasts`. Hydrus has the parent
`character:cammy white` → `series:street fighter` and the sibling `breasts` → `boobs`.

1. **After the migration,** both tables have `character:cammy white` and `breasts`. Everything works as before.
2. **After the next sync,** `tags` is unchanged and `displayTags` is `boobs`, `character:cammy white`,
   `series:street fighter`. Nothing is sent to Hydrus.
3. **Searching** for `series:street fighter`, `boobs` or `breasts` finds the image.
4. **Ranking** sees one content tag (`boobs`) and two identity tags. Users who compared the image rebuild once.
5. **The user adds `leotard` in Mimi.** It's in both sets straight away, and the next sync pushes only `leotard`.
6. **The user removes `breasts` in Mimi.** It leaves `tags`, but `boobs` stays in `displayTags` for now. The next sync
   deletes `breasts` from Hydrus, reads the file again, and `boobs` goes.
7. **The user removes the connection.** `displayTags` goes back to matching `tags`. After reconnecting, the first sync
   brings the display tags back and pushes none of them.

## Testing

- The migration copies every stored tag link.
- A parent adds to `displayTags`, a sibling replaces in it, and `tags` and Hydrus are untouched. The fake Hydrus needs
  siblings as well as its parents.
- A second sync with no changes writes nothing to Hydrus, changes no display tags and marks nobody stale.
- Removing the connection and syncing again pushes no implied tag.
- An edit changes both tables, and the next sync corrects the display tags.
- Search, including negated and wildcard terms, matches either set. An item with a tag in both sets is counted once.
- Rank scores, affinities and matchmaking use display tags only.
- Renames, merges and deletes update both tables, and implied-only tags answer `409` or count as `skipped`.
- A namespace rename that skips tags keeps the `old:` rank tag rule and adds `new:`. One that skips none moves it.
- Deleting and pruning media removes display links.
- **Against the real Hydrus:** check that metadata read straight after adding a tag already has its new siblings and
  parents. If it lags, those items are only right after the following sync.

## Out of scope

- **Sibling and parent rules in Mimi.** The table leaves room for them.
- **Editing Hydrus's siblings and parents** from Mimi.
- **Discounting parents in ranking**, until there are measurements that call for it.
- **Automatic syncs.** Syncs stay manual.

## Acceptance

- `Media_DisplayTags` holds every item's complete display tags, and no code path sends its contents to Hydrus.
- The sync's tag rules (`service/hydrusPlanner.ts`) are unchanged.
- After a full sync, each linked item's `displayTags` matches Hydrus's display tags for the synced services.
- Every search that matched an item by a positive term before still matches it.
- Ranking reads display tags only, and a sync that changes no display tags causes no rebuild.
- `GET /rank/agreement` is recorded before and after the first sync, in summary.md.
- The README covers `displayTags`, which field to edit, and the new sync total.

## Questions and answers

1. ~~**Should `tags` stay the stored tags, with display tags in a new field?**~~ **Answered:** yes. Existing clients keep
   working, and the field people edit is the safe one. The cost is that clients must switch to `displayTags` to show
   the new tags.
2. ~~**Are display tags allowed to be out of date between an edit and the next sync?**~~ **Answered:** yes. A client that
   wants them right immediately can already sync one item, with `POST /hydrus/sync` and `{ "media": [id] }`.
3. ~~**Should parents count fully in ranking?**~~ **Answered:** yes for now, and compare `GET /rank/agreement` before and
   after. Rank tag rules can already exclude a parent that turns out to be noise.
4. ~~**Should removing the connection reset display tags?**~~ **Answered:** yes. Otherwise they'd slowly go wrong with
   nothing to correct them. The cost is that implied tags disappear until you reconnect and sync.
5. ~~**Should renaming or deleting an implied-only tag be refused?**~~ **Answered:** yes, with a `409`. Allowing it would
   look like it worked until the next sync undid it.
6. ~~**Should suggestions offer replaced names such as `breasts`?**~~ **Answered:** yes, since searching for them works.
   The alternative is to suggest only display names, but then typing `breasts` would suggest nothing.
