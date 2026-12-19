# Implementation Plan: Tag suggestions

Implements `specs/21-tag-suggestions/spec.md`. A small change with no schema migration:

- The "has a file" condition at the top of `mediaQueryParts` (`repository/media.ts`) becomes one shared SQL fragment,
  so `GET /media` and the suggestion counts use the same text.
- A new repository query, `suggestTags`, and a service function that parses `search`, `count` and `namespace`.
- `GET /tags` returns suggestions when `search` is given, and the plain list as today when it isn't.
- A `TagSuggestion` wire type, tests, and README docs.

## Checked while planning

Checked against a copy of the live database (2026-12-19; the copy was deleted afterwards):

- **Size:** 1,709 tags; 28,443 tag links; 2,825 media rows (670 mounted, 2,825 with a `HydrusFiles` row marked
  `inHydrus`).
- **Tags with no media that has a file:** 13 even while Hydrus is connected. These are left out of suggestions
  (question 2).
- **No duplicate links.** `Media_Tags` has `PRIMARY KEY (mediaID, tagID)` and `HydrusFiles` has `mediaID` as its
  primary key, so each link joins to at most one row. `COUNT(*)` gives the same answer as `COUNT(DISTINCT Media.id)`.
- **Two forms of the query** (fastest of 5 runs, in ms). Both gave identical results in every case.

  | `search` | Connected | Join every link, then filter | Filter tags first |
  | --- | --- | --- | --- |
  | `e` | yes | 22.4 | 16.6 |
  | `e` | no | 11.3 | 11.3 |
  | `a` | yes | 17.6 | 13.0 |
  | `el` | yes | 6.3 | 3.1 |
  | `owl` | yes | 5.1 | 2.2 |

- **Order matches the spec.** `el` gives `elf (58)` (tier 1), then `series:elden ring (11)`, `character:ellen joe (2)`
  (tier 2), then tier 3. `owl` gives `creator:owler (9)`, `artist:owler (3)` (tier 2), then
  `character:bombchu bowling alley operator (1)` (tier 3).

## Decisions

| Topic | Decision |
| --- | --- |
| Shared "has a file" condition | `repository/media.ts` exports `HAS_FILE_SQL = '(Media.isMounted = 1 OR (? = 1 AND hf.inHydrus = 1))'`. It takes one parameter (1 when Hydrus is connected), and needs `HydrusFiles` joined as `hf`. `mediaQueryParts` uses it in place of its literal. `repository/tags.ts` imports it from `./media`. This creates no import cycle: `media.ts` imports only `entity/`, `util/chunk`, `./rank` and `./hydrusFiles`, and none of those import `tags.ts`. |
| Query | `suggestTags(db, text, { namespace, count, hydrusActive })` in `repository/tags.ts`. The tags are filtered first, then their links are counted: `WITH matched AS MATERIALIZED (SELECT id, name, <tier> AS tier FROM Tags WHERE instr(name, ?) > 0 [AND <namespace filter>]) SELECT matched.name, COUNT(*) AS count FROM matched JOIN Media_Tags … JOIN Media … LEFT JOIN HydrusFiles hf ON hf.mediaID = Media.id WHERE ${HAS_FILE_SQL} GROUP BY matched.id ORDER BY matched.tier, count DESC, matched.name LIMIT ?`. The inner joins leave out tags with no media that has a file. `MATERIALIZED` needs SQLite 3.35 or later; the project has 3.52. Only fixed SQL text is put into the query string; every value is a bound parameter. |
| Tier | `CASE WHEN substr(name, 1, length(:t)) = :t THEN 0 WHEN namespace IS NOT NULL AND substr(subtag, 1, length(:t)) = :t THEN 1 ELSE 2 END`, using the generated columns from migration 6. |
| Namespace filter | Reuse the conditions `getTagNames` already builds. Pull that code into a small helper, so the plain list and suggestions read `namespace` the same way: `= ?`, or `IS NULL` for the empty value. |
| Parsing | `tagService.suggestTags(db, query)`, where `query` is `req.query`. `search` must be one string, or `400 search must be a single string`. If the trimmed value is empty, `400 search can't be empty`; this is checked before `normalizeName`, so the message names the parameter. Otherwise the value goes through `normalizeName`. `count` must be one string matching `^[1-9]\d*$` with a value of 100 or less, or `400 count must be a whole number from 1 to 100`. `namespace` is parsed as `listTags` parses it today. |
| `count` without `search` | `400 count needs search`. Before this change, `count` on `GET /tags` was ignored. Nothing sends it today; `etc/media-tagger.html` calls `/tags` with no parameters. |
| Connection check | `isHydrusActive(db)` (`service/fileSource.ts`) once per request, as `GET /media` does. |
| Route | `routes/tags.ts`, `GET /`: if `req.query.search !== undefined`, answer `tagService.suggestTags`; otherwise `listTags` as today. `authenticate` is unchanged. No change to `app.ts`. |
| Wire type | `api-types/tags.ts`: `TagSuggestion { name: string; count: number }`, exported through `api-types/index.ts`, which already re-exports `./tags`. |

### Files

| File | Change |
| --- | --- |
| `repository/media.ts` | export `HAS_FILE_SQL`; `mediaQueryParts` uses it |
| `repository/tags.ts` | `suggestTags`; namespace-condition helper shared with `getTagNames` |
| `service/tagService.ts` | `suggestTags` (parsing, connection check) |
| `routes/tags.ts` | branch on `search`; route comment |
| `api-types/tags.ts` | `TagSuggestion` |
| `test/integration/tagSuggestions.test.ts` | new |
| `README.md` | endpoint table row and the `/tags` section |
| `specs/21-tag-suggestions/spec.md` | "Implementation notes" at the end |

## Tasks

The tasks are small and run in order, in this session, with no subagents. Each ends with `npm run build` and
`npm test` passing.

1. **Shared condition.** Export `HAS_FILE_SQL` and use it in `mediaQueryParts`. This is a refactor only: the existing
   `mediaSearch`, `loanedMedia` and `mediaMirrorSearch` tests must pass unchanged.
2. **Query.** `suggestTags` in `repository/tags.ts`, plus the namespace helper. `getTagNames`'s existing tests must
   still pass.
3. **Service and route.** `tagService.suggestTags`, the route branch, and `TagSuggestion`. New
   `test/integration/tagSuggestions.test.ts`, on a database seeded with `insertMountedTestMedia`,
   `insertTestMedia` (unmounted), `insertLoanedTestMedia` and `insertTagLink`. It checks:
   - **Matching:** a substring anywhere; `Creator : Ow` is normalized to `creator:ow`; `%`, `_` and `*` match
     literally (seed tags such as `100%` and `a_b`).
   - **Order:** the three tiers; within a tier by count, then by name; `owl` puts `creator:owler` (tier 2) before
     `growl` (tier 3) even when `growl` has more media.
   - **Counts:** an unmounted item isn't counted. A loaned item isn't counted with no connection, and is counted once
     connected (`FakeHydrus` and `PUT /hydrus`, as `loanedMedia.test.ts` does). For one tag, `count` equals `total`
     from `GET /media?tags=["<tag>"]`, both disconnected and connected.
   - **Left out:** a tag with no links; a tag only on unmounted media; a tag only on loaned media while disconnected,
     which appears once connected.
   - **`namespace`:** `?namespace=creator&search=ow` and `?namespace=&search=ow`.
   - **`count`:** default 10; 1 and 100 accepted; `400` for 0, 101, `abc`, `1.5` and a repeated `count`.
   - **Errors:** `400` for `search=`, `search=%20%20`, a repeated `search`, and `count` without `search`.
   - **Unchanged:** `GET /tags` and `GET /tags?namespace=creator` without `search` give the same `string[]` as before.
   - **Authentication:** `401` without a token in multi-user mode (`createMultiUserApp`).
4. **Live check.** Not committed. Copy `db/media.sqlite3` (with `-wal` and `-shm`) to the scratchpad, open the copy
   with the app, and check:
   - **Timing:** `GET /tags?search=e` takes under 50 ms (the fastest of 5 runs), connected and disconnected. Record the
     numbers in the summary.
   - **Results:** `el` and `owl` give the order recorded above.

   The real database isn't touched, and the copy is deleted afterwards.
5. **Docs.** In the README, add `search` and `count` to the `/tags` section and the endpoint table, describe the two
   response shapes, and note that counts follow `GET /media`'s file-source rule. Add an "Implementation notes" section
   to the spec: the filter-first query, `COUNT(*)`, the `400` messages, and `count` without `search`.

## Risks

- **Growth.** Short searches count every link of the tags they match, so their time grows with the number of tag
  links. About 17 ms at 28,000 links suggests a few hundred thousand links before 100 ms. If it gets slow, the cheap
  fixes are a minimum `search` length on the front end, or caching counts per tag and clearing them on tag writes.
  Neither is needed now.
- **Counts move with the connection.** While Hydrus is disconnected, counts drop to mounted media only, and suggestions
  for tags used only on loaned items disappear. This matches what `GET /media` would find, as the spec intends, but it
  can look odd. The README says so.
- **Drift from `GET /media`.** If the file-source rule changes, both queries change with it, because they share
  `HAS_FILE_SQL`. The test that compares `count` with `GET /media`'s `total` would catch anything that diverges.

## Acceptance

The spec's acceptance list, plus:

- `npm run build` and `npm test` pass.
- The live check (task 4) is under 50 ms, and its numbers are recorded in `summary.md`.
- `progress.md` and `summary.md` are written as the user's global instructions describe.
