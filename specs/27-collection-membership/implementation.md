# Implementation plan: collection membership

Plan for [spec.md](spec.md). Drafted 2026-12-23 against `d1da3bd`, with 1,365 tests passing. The spec's questions are all
answered. Calls made while planning are under "Decisions made in planning". The tasks build on each other and mostly touch
the same few files, so this is built in one pass without subagents.

## Approach

**One search path, three users.** `GET /media`, the matchup pool and "add by query" must agree on what a search matches.
They all go through `mediaQueryParts`, so the collection filter goes in there once.

**The visibility check gets its own file.** `mediaService` and `rankService` both need to know whether the caller may
see a collection, but `collectionService` already imports `mediaService`. Moving `findCollection` to
`service/collectionAccess.ts`, which imports only the repository, avoids a circular import.

**Membership writes touch only the rows that change.** `replaceCollectionMedia` stays for `PUT` with `media`. The new
routes never use it.

**No migration.** `CURRENT_VERSION` doesn't change.

## Tasks

1. **Types.**
   - `api-types/collections.ts`: `AddCollectionMediaBody` (a union of `{ media }` and `{ query }`),
     `AddCollectionMediaResponse`, `RemoveCollectionMediaBody`, `RemoveCollectionMediaResponse` and
     `MoveCollectionMediaBody`. Re-export them from `entity/collection.ts`. The comment on `thumbnails` says how they're
     chosen.
   - `entity/mediaSearch.ts`: `collection?: number` on `MediaSearch`, and `'collection'` in `MediaSort`.

2. **Query parsing** (`util/queryParams.ts`):
   - `collection`: a positive whole number, else `400`. `sort=collection` without `collection` is a `400`.
   - `parseMediaSearch` takes `allowCollection`, true by default. With it false, `collection` and `sort=collection` get a
     `400` saying a saved search can't store a collection. `allowIncludes` keeps its meaning.
   - Move the check that a query object has the right shape (`tags` an array, everything else a string) out of
     `savedSearchService.parseQuery` into a shared `queryObjectToRaw(raw)`. Saved searches then parse its result with
     `allowCollection: false`, and adding by query with it true.

3. **Media repository** (`repository/media.ts`):
   - `mediaQueryParts` adds `JOIN Collections_Media cm ON cm.mediaID = Media.id AND cm.collectionID = ?` when `collection` is
     set. Its parameter goes with the user join's, in the order the joins appear in the SQL, before every `WHERE`
     parameter.
   - `ORDER_BY.collection` is `cm.position, Media.id`.
   - `needsUserJoin` treats `collection` like `id` and `newest`. It currently assumes any other sort needs user data.
   - `getMediaIDs(db, search, options)`: the IDs of every match, in the search's order, with no tag lists. It selects
     `rankScore` as well when sorting by rank, since the `ORDER BY` uses it.

4. **Visibility** (`service/collectionAccess.ts`): move `findCollection` here unchanged.

5. **Searching** (`service/mediaService.ts`, `service/rankService.ts`):
   - `prepareSearch(db, user, search, needsRank)`: checks the collection is visible, calls `ensureFresh` if rank scores are
     needed, and returns `hydrusActive`, which is `hasHydrusConnection` with a collection and `isHydrusOnline` without.
     `searchMediaNodes` and adding by query both use it, so they can't disagree. It must run outside a transaction.
   - `matchupPool` checks that the collection is visible, and keeps `isHydrusOnline`.
   - `GET /search/:id/media` needs nothing: it runs through `searchMediaNodes`.

6. **Collection repository** (`repository/collections.ts`):
   - `appendCollectionMedia(db, id, mediaIDs)`: inserts after the highest position.
   - `removeCollectionMedia(db, id, mediaIDs)`: deletes in chunks, and returns the IDs that were there.
   - `moveCollectionMedia(db, id, mediaID, before)`: for a neighbour, shifts every position from the neighbour's up by one
     with a single `UPDATE`, then puts the item in the gap. For `null`, one past the highest position.

7. **Collection service** (`service/collectionService.ts`):
   - `addCollectionMedia`: parses the body, and for a query runs `prepareSearch` before opening the transaction. Inside it:
     `findCollection` for writing, work out the IDs (`assertMediaExist` for a list, `getMediaIDs` for a query), drop the ones
     already there, check the 10,000 limit (`409`, with how many would fit), then append.
   - `removeCollectionMedia`: clears the cover if it was removed.
   - `moveCollectionMedia`: `404` and `400` as in the spec. Moving an item to where it already is changes nothing.
   - A shared `touch` moves `updatedAt` forward with the existing `Math.max(Date.now(), row.updatedAt + 1)`, and is only
     called when something changed.
   - Split `buildSummaries(db, rows, withThumbnails)` out of `listCollections`. `?media=ids` uses it for one collection, on
     `GET /:id`, `POST` and `PUT`, so nodes are never loaded.
   - `selectThumbnails` takes the first items in order, and loses its `random` parameter.

8. **Routes** (`routes/collection.ts`): `POST` and `DELETE /:id/media`, `PUT /:id/media/:mediaID`, and the query passed
   through on `POST /` and `PUT /:id`. All use `authenticate`. Update the route list in the comment at the top.

9. **Tests**, written alongside each task:
   - **`test/integration/collectionMedia.test.ts`** (new): the spec's worked example from start to finish, then the cases
     below.
     - Adding: ten adds sent at once are all kept; skipped items stay in place; a query with more than 500 matches adds
       them all, in `rank` and `rating` order; copying from another collection; `count`, `offset` and `include` in a query
       are refused; both or neither of `media` and `query` is a `400`; passing the limit is a `409` that adds nothing.
     - Removing: repeating it is harmless, and a removed cover is cleared.
     - Moving: to the start, the middle and the end; with gaps in the positions; before itself; a neighbour that isn't in
       the collection.
     - Every route: `401`, `403` and `404`, and `updatedAt` staying put when nothing changed.
   - **`test/integration/mediaSearch.test.ts`**: the filter with other filters, paging and `total`; `sort=collection`;
     someone else's private and public collections; loaned items kept while Hydrus is offline with `collection`, and left out
     without it. The same filter on `GET /search/:id/media`, and on the matchup pool.
   - **`test/unit/queryParams.test.ts`** and **`savedSearchService.test.ts`**: parsing, and saved searches refusing it.
   - **Thumbnails:** in `collectionService.test.ts`, the two tests about random draws become tests of the order. In
     `collection.test.ts`, "picks different media on different requests" becomes "gives the same thumbnails every time".
   - **`?media=ids`** on all three routes.

10. **Docs:** the README's endpoint table, the `GET /media` parameter table (`collection` and `sort`), and the `/collection`,
    `/search` and `/rank/matchup` sections. Add a line to spec 12's "Implementation notes" saying that thumbnails are no
    longer random.

11. **Check and write up:** the tests, `npm run build`, the live check, then `summary.md`. Also run `npm run check` in
    `../mimi`, which compiles these types under its own settings.

## Order

1 to 5 first: that's the read side, and `GET /media?collection=` can be tested using collections made with today's `POST`.
Then 6 to 8. The thumbnail change is independent of the rest.

## Running the tests

`npm test` takes about a minute. The test files share nothing (in-memory databases, temp folders named by process), so
they can run as separate processes. Split five ways, on 2026-12-23, the same 1,365 tests took 34 seconds. From Git Bash:

```sh
M="npx mocha --no-config --require tsx/cjs --require test/helpers/setup.ts --timeout 10000 --reporter dot"
I=test/integration; O=$(mktemp -d)
$M test/unit/*.test.ts > $O/1 2>&1 &
$M $I/[a-g]*.test.ts > $O/2 2>&1 &
$M $I/h*.test.ts > $O/3 2>&1 &
$M $I/[i-r]*.test.ts > $O/4 2>&1 &
$M $I/[s-z]*.test.ts > $O/5 2>&1 &
wait; grep -hE "passing|failing" $O/*
```

There must be five "passing" lines, or a group crashed. `--no-config` matters: without it, `.mocharc.json` adds every test
file to each group.

## Live check

This writes collections, so it runs on a copy of the live database made with `VACUUM INTO`, served on port 3001. The live
database isn't touched. It makes no Hydrus edits: no sync is run.

1. Create a collection. Add a large search by query and check that `added` matches the search's `total`. Time it.
2. Time `GET /media?collection=…&sort=collection` on the first and last pages, and `GET /media` without a collection against
   the current build. The second shouldn't change.
3. Remove the added items with one `DELETE`, and check that the collection is as it was.
4. Move an item to the start of the largest collection. Time it.
5. Load `GET /collection?thumbnails=true` twice, and check that the answers match.

Then stop the server and delete the copy.

## Risks

- **SQL parameters in the wrong order.** The rank score, both joins and the filters all bind parameters, and a mix-up gives
  wrong results rather than an error. The tests combine `collection`, `sort=rank`, `include=user` and `tags` in one request.
- **Waiting forever on a transaction.** `prepareSearch` can open one through `ensureFresh`. Calling it inside
  `withTransaction` would hang. A test adds by `sort=rank` with stale affinities.
- **Existing clients.** The one change to current behavior is how thumbnails are chosen. The front end doesn't use
  `/collection` yet.

## Decisions made in planning

- **A. `POST /collection` and `PUT /collection/:id` read only `media` from the query string.** They ignore query parameters
  today, and still ignore any others. The `GET` routes keep refusing unknown ones. `GET /collection` doesn't take `media`,
  since it already answers with IDs.
- **B. A repeated ID is refused when adding, but harmless when removing.** The spec asks for the first. For the second, the
  same item can only be removed once, so there's nothing to get wrong.
- **C. Moving an item to where it already is** answers `204` and leaves `updatedAt` alone.
- **D. An empty query (`{}`) is allowed** and adds all media, up to the limit. Requiring a filter is the front end's rule.
- **E. A search that matches nothing** answers `200` with `added: []`.
