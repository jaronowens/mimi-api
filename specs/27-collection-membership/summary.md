# Summary: collection membership

Implements [spec.md](spec.md) following [implementation.md](implementation.md), on the branch `collection-membership`.
Built 2026-12-23. There is no schema change.

## What was built

- **Reading:** `GET /media?collection=<id>`, with `sort=collection` for the collection's own order. It also works on
  `GET /search/:id/media` and limits the pool of `GET /rank/matchup`. Saved searches refuse to store it.
- **Changing:** `POST` and `DELETE /collection/:id/media`, and `PUT /collection/:id/media/:mediaID` to move one item. Adding
  takes a list of IDs or a search.
- **`?media=ids`** on `GET /collection/:id`, `POST /collection` and `PUT /collection/:id`, which loads no nodes.
- **Card thumbnails** are the cover, then the first items in collection order, in place of a random pick.
- **Where things are:** `service/collectionAccess.ts` holds the visibility check. `prepareSearch` in
  `service/mediaService.ts` is shared by `GET /media` and adding by search, so both match the same media. `getMediaIDs` in
  `repository/media.ts` finds every match without building nodes.
- **Docs:** the README, and a note in spec 12 about thumbnails.

## Tests

1,392 passing, 0 failing (1,365 before). The build is clean, and so is `npm run check` in the front end, which uses these
types. The new routes are covered in `test/integration/collectionMedia.test.ts`.

## Live check

Run on copies of the live database (2,830 media), with the build from before this work alongside for comparison. The live
database wasn't touched, and nothing was sent to Hydrus.

| | |
| --- | --- |
| Add the whole library, sorted by rank | 322 ms, in the same order as `GET /media?sort=rank` |
| First and last page of a 2,830-item collection | 14 ms and 46 ms |
| Move the last item to the start | 10 ms |
| Undo the add (remove 2,827 items) | 21 ms, back to the original three |
| `GET /collection/:id`, full and with `?media=ids` | 2,380 KB and 13 KB |

`GET /media` without a collection takes the same time as before. `GET /collection?thumbnails=true` gave the same answer
twice.

## Bugs found and fixed

None in the finished code. One new test failed at first because it linked made-up media IDs. Foreign keys are enforced on the
connection, so it now inserts real rows.

## Noticed, not changed

- The comment on `deleteCollectionRow` in `repository/collections.ts` says foreign keys aren't enforced. They are, on
  every connection (`configureConnection` in `repository/schema.ts`).

## Deviations from the plan

- Saved searches refusing `collection` is tested through the routes, not in `savedSearchService.test.ts`.
