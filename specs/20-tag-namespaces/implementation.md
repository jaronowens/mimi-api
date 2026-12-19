# Implementation Plan: Tag namespaces

Implements `specs/20-tag-namespaces/spec.md`. Migration 6 adds two generated columns to `Tags`. Most of the work is
small changes to code that already exists:

- `util/tags.ts` gets the colon-spacing rule, and the check for names a new tag can't have moves there from
  `tagService.ts`, so the Hydrus planner can use the same check.
- `TagTerm` (`entity/mediaSearch.ts`) gains a `kind`. `parseTagTerm`, `tagTermClause`, `serializeMediaSearch` and
  the saved-search helpers switch on it.
- `renameOrMergeTag` is split so its body can run inside a caller's transaction. The namespace rename calls it once for
  each tag in the namespace.
- A new `/namespaces` router, and a `namespace` filter on `GET /tags`.

Checked against the live database while planning (read-only, 2026-12-18): 1,709 tags, 1,388 namespaced, none with
spaces at the first colon, none with a leading colon, none containing `*`, no saved searches, no rank exclusions. The
`sqlite3` package has SQLite 3.52.0, which supports `ALTER TABLE … ADD COLUMN … GENERATED ALWAYS … VIRTUAL` and
indexes on such columns.

## Decisions

| Topic | Decision |
| --- | --- |
| Where the name rules live | `util/tags.ts` exports `normalizeName(raw)` (today's `normalizeTag` plus removing whitespace around the first colon; throws `400` for a non-string or an empty result) and `checkNewTagName(name): string \| null` (the reason a **new** tag can't have this name, or `null`). `normalizeTag` stays as an alias of `normalizeName`, so existing imports keep working. `assertAllowedTagName` moves from `tagService.ts` into `util/tags.ts` and throws `checkNewTagName`'s reason as a `400`. |
| Which names are refused | _Decided while planning._ `checkNewTagName` refuses: a leading `-` (today's rule), an empty subtag (`instr(':') > 0` with nothing after the first colon, `:` alone included), `*`, a name ending in `:*`, a name starting with `*:`. |
| Lookups vs. new names | _Decided while planning._ The refusals apply only where a name is **created**: `createTag`, the target of `renameOrMergeTag`, `setMediaTags`, and the planner's `mimiForm`. Lookups (`getTagDetail`, `removeTag`, the source name of a rename) only normalize. That way a legacy tag the new rules refuse can still be read, renamed and deleted, as the spec says. |
| `TagTerm` | `{ kind: 'tag' \| 'namespace' \| 'subtag', name: string, negated: boolean }` in `entity/mediaSearch.ts`. For `namespace` and `subtag` terms, `name` is the bare namespace or subtag (`creator`, `owler`). The spec's "TagTerm in `api-types/`" was a slip: it's internal, and saved searches already go over the wire as raw strings, so no wire type changes. |
| Writing a term back as a string | New `termString(term)` in `util/queryParams.ts`: `-`? plus `name`, `name:*` or `*:name`. Used by `serializeMediaSearch`, `groupKey` and `unknownTags`, which today each build the string themselves. |
| Parsing a term | `parseTagTerm`: strip the `-`, `normalizeName` the rest, then: `*`, `*:*`, `:*` → `400`. Both `*:` at the start and `:*` at the end (`*:x:*`) → `400`. Ends with `:*` → `namespace`, and the namespace must be non-empty with no `:` (it couldn't match anything) → else `400`. Starts with `*:` → `subtag`, which must be non-empty and may contain colons. Anything else → `tag`, as today, including today's "can't start with `-` after the negation" check. |
| Rank exclusions | _Changed from the spec._ The spec says exclusions should read the generated `namespace` column. But a pattern is a **string prefix** ending in `:`, so `series:nier:` matches `series:nier:automata` today. The column would stop that match, and the spec's acceptance says exclusions behave exactly as before. So `excludedSQL` and `isExcluded` stay as they are. The only change is that `normalizePattern` (`rankModel.ts`) uses `normalizeName`, so `creator : ` is stored as `creator:`, the same way a tag would be. |
| Unknown terms in saved searches | `withUnknownTags` checks each kind against its column with one query each: `getExistingTagNames` (exists), plus new `getExistingNamespaces(names)` and `getExistingSubtags(names)`. `unknownTags` lists the term strings (`creator:*`, `*:owler`, `owler`) without the `-`. The `api-types/user.ts` comment changes from "tags" to "terms". |
| Rewriting saved searches | `renameTagInSavedSearches` becomes a wrapper over `rewriteSavedSearchTerms(db, rewrite: (term) => TagTerm)`, which keeps today's de-duplication of terms and groups. New `renameNamespaceInSavedSearches(db, old, new)` rewrites `namespace` terms only. Exact `old:x` terms are rewritten by the per-tag renames. |
| Namespace rename | New `service/namespaceService.ts`. `renameNamespace(db, rawOld, rawNew)`: the old name is `normalizeName`d. The new name is `normalizeName`d and refused with `400` if it's empty, contains `:` or `*`, starts with `-`, or equals the old one. Then, in one `withTransaction`: `getTagsInNamespace(old)` (`404` if none); for each tag, `renameOrMergeInTransaction(db, tag, \`${new}:${tag.subtag}\`)`, counting renamed and merged; then `renameExclusionPattern(db, 'old:', 'new:')` and `markStale` for the users it returns; then `renameNamespaceInSavedSearches`. Answers `{ namespace: new, renamed, merged }`. |
| `renameOrMergeTag` split | The body inside `withTransaction` becomes `renameOrMergeInTransaction(db, tag: TagRow, newName): Promise<'renamed' \| 'merged' \| 'unchanged'>`. The rank hooks and the saved-search rewrite stay in it, so a namespace rename gets exactly the per-tag behavior. `renameOrMergeTag` keeps its checks and its response. |
| Migration 6 | In `repository/schema.ts`, self-contained: it doesn't import `util/` or services, so its behavior is frozen. (1) The two `ALTER TABLE … ADD COLUMN … VIRTUAL` statements and two indexes from the spec. (2) Select the tags with whitespace next to the first colon, and compute each new name with a local copy of the rule. Skip any result that would have an empty subtag. One at a time: if another tag already has the new name, `INSERT OR IGNORE` the links across, delete the old tag's `TagAffinities` and `Media_Tags` rows, and delete it. Otherwise `UPDATE` the name. In both cases, rewrite `RankExclusions` (`INSERT OR IGNORE` + `DELETE`). (3) If anything changed: rewrite saved queries by parsing each `SavedSearches.query`, mapping every tag string `x`/`-x` in `tags` through the rename map, and writing it back; then set `stale = 1` for every `RankState` row. Duplicate terms that a merge leaves in a saved query are harmless (an OR of the same term), and stay. |
| `GET /tags?namespace=` | `req.query.namespace`: missing → every tag; a string → `normalizeName` unless it's empty, then `getTagNames({ namespace })` where `''` means `IS NULL`; an array or other value → `400`. |
| `GET /namespaces` | `SELECT t.namespace, COUNT(DISTINCT t.id) AS tagCount, COUNT(DISTINCT mt.mediaID) AS mediaCount FROM Tags t LEFT JOIN Media_Tags mt ON mt.tagID = t.id WHERE t.namespace IS NOT NULL GROUP BY t.namespace ORDER BY t.namespace`. |
| Router | `routes/namespaces.ts`, mounted in `app.ts` as `app.use('/namespaces', requireDatabase, namespacesRouter)`. Every route uses `authenticate`, as `/tags` does. Add `/namespaces` to the 503 list in `app.ts`'s comment and in `routes/middleware.ts` if it lists routes. `app.ts` has uncommitted changes. Leave them alone and only add the mount. |
| Wire types | `api-types/tags.ts` gains `NamespaceSummary { namespace, tagCount, mediaCount }` and `NamespaceRename { namespace, renamed, merged }`. |

### Files

| File | Change |
| --- | --- |
| `util/tags.ts` | `normalizeName`, `checkNewTagName`, `assertAllowedTagName`; `normalizeTag` alias |
| `repository/schema.ts` | migration 6, `CURRENT_VERSION = 6` |
| `repository/tags.ts` | `getTagNames({ namespace? })` (replaces `getAllTagNames`), `getTagsInNamespace` (returns `id`, `name`, `subtag`), `listNamespaces`, `getExistingNamespaces`, `getExistingSubtags` |
| `entity/mediaSearch.ts` | `TagTerm.kind` |
| `util/queryParams.ts` | `parseTagTerm` kinds, `termString`, `serializeMediaSearch` uses it |
| `repository/media.ts` | `tagTermClause` picks `Tags.name`, `Tags.namespace` or `Tags.subtag` by kind |
| `service/tagService.ts` | imports the rules from `util/tags.ts`; lookups normalize only; `renameOrMergeInTransaction`; `listTags(db, rawNamespace?)` |
| `service/namespaceService.ts` | new: `listNamespaces`, `renameNamespace` |
| `service/savedSearchService.ts` | `rewriteSavedSearchTerms`, `renameNamespaceInSavedSearches`, `groupKey` and `withUnknownTags` by kind |
| `service/rankModel.ts` | `normalizePattern` uses `normalizeName` |
| `service/hydrusPlanner.ts` | `mimiForm` uses `checkNewTagName` |
| `routes/tags.ts`, `routes/namespaces.ts`, `app.ts` | `namespace` filter; new router and mount |
| `api-types/tags.ts`, `api-types/user.ts` | new types; comment |
| `README.md` | routes table, tag search syntax, namespaces section |

## Tasks

All tasks are small and depend on each other in order, so they run in this session, with no subagents. Each ends with
`npm run build` and `npm test` passing.

1. **Name rules.** `util/tags.ts`, moving `assertAllowedTagName`, splitting lookups from creation in `tagService.ts`,
   and `mimiForm` in the planner. Tests (new `test/unit/tags.test.ts`): whitespace removed at the first colon only
   (`creator : owler`, `series:honkai: star rail` unchanged, `:)` unchanged); each refused form; `-` still refused.
   Integration (`tags.test.ts`): `POST /tags/creator%3A` → `400`; a legacy `creator:` tag inserted directly can
   still be read, renamed and deleted. Planner (`hydrusPlanner.test.ts`): `creator:` and `x:*` from Hydrus land in
   `skippedTags`; `creator : owler` and `creator:owler` map to one Mimi tag.
2. **Migration 6 and the tag repository.** Tests (`schema.test.ts`): after `migrate`, `namespace`/`subtag` for
   `creator:owler`, `series:nier:automata`, `:)`, `owler`, `2b (nier:automata) (cosplay)`. Both indexes exist.
   `migrateTo(5)`, then seed `creator : owler` (2 media, one shared with `creator:owler`), `creator:owler`, `meta :x`
   (renamed, no collision), an exclusion `creator : owler`, a saved search using `-creator : owler`, and a `RankState`
   row. After `migrate`: merged links with no duplicates, old tag gone, `meta:x` renamed with the same id, exclusion and
   saved search rewritten, `stale = 1`, `checkForeignKeys` passes. A database with no affected names: nothing changes,
   and `RankState` isn't touched.
3. **Search terms.** `TagTerm.kind`, `parseTagTerm`, `termString`, `tagTermClause`, the serializer. Tests
   (`queryParams.test.ts`): each kind parsed; `-creator:*`; `Creator : *` normalizes to `creator:*`; each refused form
   → `400`; round trip through `serializeMediaSearch`. Integration (`mediaSearch.test.ts`): `creator:*`, `-creator:*`,
   `*:alfie` (matches `character:alfie`, `series:alfie` and a bare `alfie`), wildcards inside an OR group with a plain
   tag, and a plain `alfie` still matching only `alfie`. A rank matchup or saved-search run using `creator:*` works.
4. **Saved searches.** `rewriteSavedSearchTerms`, `renameNamespaceInSavedSearches`, `withUnknownTags` by kind. Tests
   (`savedSearchService.test.ts`, `search.test.ts`): `unknownTags` lists `nobody:*` and `*:nothing` but not
   `creator:*`; a tag rename leaves a `creator:*` term alone; a namespace rename rewrites `creator:*`, `-creator:*` and
   exact `creator:x` terms, and de-duplicates.
5. **Listing.** `GET /tags?namespace=`, `GET /namespaces`. Tests: `?namespace=creator`, `?namespace=Creator`,
   `?namespace=` (no-namespace tags only, `:)` included), an unknown namespace → `[]`, `?namespace=a&namespace=b` →
   `400`; `GET /namespaces` counts, with one media item holding two tags in a namespace counted once, and unmounted
   media counted; `401` without a session.
6. **Namespace rename.** `renameOrMergeInTransaction`, `namespaceService.renameNamespace`, `PUT /namespaces/:namespace`.
   Tests: `artist` → `creator` with one plain rename and one collision answers `{ renamed: 1, merged: 1 }`; links are
   correct; the `artist:` exclusion becomes `creator:` (and is dropped when `creator:` already exists); users with
   comparisons on the merged tags are stale; saved searches rewritten; `404` for an unknown namespace; `400` for `''`,
   `a:b`, `a*`, `-a`, and the same name; a failure partway (stub a hook to throw) rolls everything back.
7. **Rank exclusions.** `normalizePattern` with `normalizeName`. Tests (`rankModel.test.ts`, `rank.test.ts`):
   `PUT /rank/exclusions` with `creator : ` stores `creator:`; `series:nier:` still excludes `series:nier:automata`;
   the existing exclusion tests pass unchanged.
8. **Worked example.** An integration test (`test/integration/namespacesExample.test.ts`) following the spec's example
   on a fixture with the real shape: `artist:owler` plus six `artist:` tags that also exist as `creator:`, a
   `chacter:` and a `chracter:` tag, `2b (nier:automata) (cosplay)`, and media with and without `creator:` tags. It
   checks every step's answer. The Hydrus step is covered by the planner tests from task 1 and the existing rename tests,
   not by this test.
9. **Live check.** Not committed. Copy `db/media.sqlite3` (with its `-wal`) to the scratchpad, open the copy with
   `createApp` (or `migrate` directly), and check: migration 6 changes no names; `GET /namespaces` matches the counts
   from planning (`character` 581, `creator` 358, …, `2b (nier` 1); `PUT /namespaces/artist` on the copy answers
   `{ renamed: 1, merged: 6 }`. The real database isn't touched. It migrates the next time the server starts, and
   migration 6 changes no names in it.
10. **Docs.** README: the `/namespaces` routes, the `namespace` filter, and the two term forms in the tag-search
    section. Add an "Implementation notes" section to the spec recording the decisions marked _Decided while planning_
    and _Changed from the spec_ above.

## Risks

- **Legacy names and `setMediaTags`.** A media item that already has a name the new rules refuse can't be re-saved
  through `PUT` media tags while that name is in the set: the whole request gets a `400`. There are none in the live
  data, and the fix is a tag rename. Tested in task 1 so the behavior is deliberate.
- **Large namespace renames.** `character` has 581 tags. Each rename runs the rank hooks and scans every saved search.
  That's fine at today's size (no saved searches), but the request does slow as the library grows. If it becomes a
  problem, the saved-search rewrite can be batched once per namespace rather than once per tag.
- **Hydrus write burst.** After a namespace rename, the next sync deletes the old tags from Hydrus and adds the new
  ones for every affected item. This is the intended outcome, but run a dry run first. It needs no code, just a line
  in the README.
- **Migration helper drift.** Migration 6 has its own copy of the colon-spacing rule. That's on purpose, so later
  changes to `normalizeName` can't change what an old migration does. A comment in each place points to the other.

## Acceptance

The spec's acceptance list, with one change: rank exclusions keep string-prefix matching (see Decisions). Plus:

- `npm run build` and `npm test` pass.
- The live check (task 9) gives the expected counts and changes no names.
- `progress.md` and `summary.md` are written as the user's global instructions describe.
