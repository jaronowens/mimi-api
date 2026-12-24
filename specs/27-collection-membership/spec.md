*Drafted by Claude (2026-12-23) from the front end's
[collections screen idea](../../../mimi/specs/ideas/collections-screen.md) and a conversation with the user. Extends
[spec 12](../12-collections/spec.md). The front-end half is
[mimi spec 06](../../../mimi/specs/06-collections/spec.md), which needs this one first. Every question is
answered. The decisions are at the end.*

The front end is getting screens for browsing and building collections. `/collection` can already create, edit, delete
and reorder collections, but it treats a collection's media as one list that is always read and written whole:

- **Two quick adds can lose one.** `PUT /collection/:id` replaces the entire list, so a client that adds an item sends
  every ID it knows about. If a second add starts before the first finishes, the last one wins.
- **Everything comes back every time.** `GET /:id`, `POST` and `PUT` answer with every item as a full node, up to 10,000
  of them, even for a rename.
- **A collection can't be paged or stepped through.** `GET /media` has no way to ask for the media in a collection.
- **"Add everything this search found" takes many requests.** `GET /media` answers at most 500 items at a time.

## Core model

**A collection is an ordered set of media. Its order is the order items were added, until the user moves one.**

- **Always ordered.** There is no unordered or shuffled setting. Anything that wants a random order (Session, Discover)
  shuffles when it starts.
- **Membership changes one step at a time.** Adding, removing and moving are their own small requests. Each says only
  what changes, so the server applies them in turn and none overwrites another.
- **A collection is a filter on `GET /media`.** Paging, sorting and the other filters then work inside a collection with
  no second set of rules.

`PUT /collection/:id` with `media` still replaces the whole list, for clients that want that.

**No schema change.** `Collections_Media` already has `position` and a `(collectionID, mediaID)` primary key.

## Reading a collection's media

### `GET /media?collection=<id>`

Keeps only the media in that collection. It combines with every other filter and works with `count`, `offset`, `include`
and `apps`.

- **`sort=collection`** is new: the collection's own order. It needs `collection`, and gets `400` without it. The default
  sort stays `id`, with or without `collection`.
- **Visibility** follows `GET /collection/:id`: a collection that doesn't exist, or is someone else's private one, gets
  `404`. A bad ID gets `400`.
- **Loaned items while Hydrus is offline** stay in the results when `collection` is given. Collections already work this
  way ([spec 22](../22-hydrus-availability/spec.md), question 2), and without it a collection would appear to shrink
  whenever Hydrus closed.
- **Items with no file anywhere** are left out, as in every `GET /media` search. So `total` can be lower than the
  collection's `mediaCount` (question 1).

The filter also works on `GET /search/:id/media`, and on `GET /rank/matchup`, where it limits the pool. The matchup pool
keeps its own rule: loaned items are left out while Hydrus is offline.

**A saved search can't store it.** `POST /search` and `PUT /search/:id` answer `400` for a `query` with `collection` or
`sort=collection` (question 2).

### `?media=ids` on `/collection/:id`

`GET /collection/:id`, `POST /collection` and `PUT /collection/:id` accept `?media=ids`, which answers with `mediaIDs`
in place of `media`: the `CollectionSummary` shape `GET /collection` already uses. A client can then read a collection's
name and membership, or rename it, without loading every node. Without the parameter, nothing changes. Any other value
gets `400`.

## Changing a collection's media

All three routes are for the owner only: someone else's public collection gets `403`, and a private or missing one gets
`404`. Each runs in one transaction. A request that changes something moves `updatedAt` forward, and one that changes
nothing leaves it alone.

### `POST /collection/:id/media`

Adds media to the end. The body has exactly one of:

- `{ "media": [12, 7] }`: 1 to 10,000 IDs, added in the order given. The rules are those for `media` in spec 12: no
  repeats, and an ID that names no media gets `400` with nothing added.
- `{ "query": { "tags": ["elf"], "rating": "4-", "sort": "rank" } }`: everything the search matches, added in the
  search's order. `query` has the same form as a saved search's, except that `collection` is allowed, so one collection
  can be copied into another. It matches what `GET /media` returns to the caller at that moment, on every page. `count`
  gets `400`: it's a page size, and accepting it could quietly add one page of a larger search.

Media already in the collection is skipped and keeps its place.

```json
{ "added": [12], "skipped": 1, "mediaCount": 41, "updatedAt": 1782200000000 }
```

`added` lists the IDs that were new, so a client can undo a large add by removing exactly those. If the additions would
take the collection past 10,000 items, the answer is `409`, it says how many would fit, and nothing is added.

### `DELETE /collection/:id/media`

Removes media: `{ "media": [12] }`, 1 to 10,000 IDs. IDs that aren't in the collection are ignored, so repeating a
removal is harmless. If the cover's media is removed, the cover is cleared, as `PUT` does.

```json
{ "removed": [12], "mediaCount": 40, "coverMediaID": null, "updatedAt": 1782200000500 }
```

The remaining items keep their order. Positions may have gaps, as they already do after media is deleted.

### `PUT /collection/:id/media/:mediaID`

Moves one item: `{ "before": 7 }` puts it directly before media 7, and `{ "before": null }` puts it at the end. `204`.

- The place is given as a neighbour, not a number. A client that has loaded one page, or whose list doesn't show items
  with no file, still knows which item it dropped this one in front of.
- `404` if `:mediaID` isn't in the collection. `400` if `before` isn't in it, or is the same item.

## Card thumbnails

`?thumbnails=true` currently picks a new random set on every request, so the cards would change each time the page
loads. Now that order means something, the cover still comes first, followed by the first items in collection order that
have a thumbnail. The same collection always gives the same three (question 3).

## Types

In `api-types/collections.ts`: `AddCollectionMediaBody`, `AddCollectionMediaResponse`, `RemoveCollectionMediaBody`,
`RemoveCollectionMediaResponse` and `MoveCollectionMediaBody`.

## Notes for implementation

- `parseMediaSearch(…, { allowIncludes: false })` is used for both saved searches and the matchup pool. Only the first
  must refuse `collection`, so that one flag has to become two.
- `parseMediaSearch` has no database access, so the visibility check belongs in the services that run the search.
- A query with `sort=rank` calls `ensureFresh` first. Do that before opening the transaction, because
  `withTransaction` calls on one connection wait for each other, and a nested one would wait forever.
- `getMedia` builds two tag lists per row. Adding by query needs only IDs, so give it an ID-only select over the same
  `mediaQueryParts`.
- A move can shift the later positions with one `UPDATE … SET position = position + 1`, rather than rewriting each row.

## Worked example

Collection 5, "Elves", holds media 3, 8 and 9, in that order. Its cover is 8.

1. **Two quick adds.** The client sends `POST /collection/5/media` with `[12]`, then with `[7]` before the first answer
   arrives. Both are kept: 3, 8, 9, 12, 7.
2. **Adding a search.** `{ "query": { "tags": ["elf"], "sort": "rank" } }` matches 9, 20 and 21. The answer is
   `added: [20, 21], skipped: 1`, and 9 stays where it was: 3, 8, 9, 12, 7, 20, 21.
3. **Undo.** `DELETE` with `[20, 21]` takes back that add and nothing else.
4. **Moving.** `PUT /collection/5/media/7` with `{ "before": 3 }` gives 7, 3, 8, 9, 12.
5. **Reading.** `GET /media?collection=5&sort=collection&count=2&offset=2` answers `total: 5` with 8 and 9.
6. **Removing the cover.** `DELETE` with `[8]` answers `coverMediaID: null`.
7. **Card.** `GET /collection?thumbnails=true` gives the thumbnails of 7, 3 and 9, every time.

## Out of scope

- **An ordered/unordered setting.** Dropped: a collection is always ordered.
- **Moving several items at once.**
- **Finding media that is *not* in a collection.**
- **Browsing other users' public collections.**

## Acceptance

- Adds sent at the same time are all kept, and new items go at the end in the order given.
- Adding by query adds every match, on every page, in the search's order, and reports what it added and skipped.
- An add that would pass 10,000 items, or that names missing media, changes nothing.
- Removing is repeatable, clears a removed cover, and leaves the order of the rest alone.
- A move puts the item directly before the one named, including when positions have gaps.
- Requests that change nothing leave `updatedAt` alone.
- `GET /media?collection=` pages, combines with the other filters, and with `sort=collection` follows the collection's
  order. Without a `collection` parameter, `GET /media` behaves as before.
- `401`, `403` and `404` follow spec 12's visibility rules on every new route and on the filter.
- A saved search can't store `collection`.
- `?media=ids` leaves out the nodes. Without it, the existing responses are unchanged.
- The README covers the new routes, the filter and sort, and how card thumbnails are chosen.

## Questions and answers (all answered 2026-12-23)

1. ~~**Should a collection's page of media include items with no file anywhere?**~~ These are items whose directory isn't
   mounted, or that Hydrus no longer has. **Answered (2026-12-23):** no. Keep `GET /media`'s rule, and let the front end show the
   difference between `mediaCount` and `total` as "2 items have no file right now". The cost is that they can't be
   removed on screen until their file is back.
2. ~~**Should saved searches be able to store `collection`?**~~ **Answered (2026-12-23):** not yet. A saved search would break when
   its collection is deleted, and nothing needs it.
3. ~~**Should card thumbnails be the first items rather than random ones?**~~ **Answered (2026-12-23):** yes. This changes a choice
   in spec 12, but it keeps the cards stable and lets the user control them by reordering.
