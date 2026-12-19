*Drafted by Claude from the follow-up to [spec 19](../19-hydrus-mirror/spec.md)'s open question 8 ("namespace search
is a separate small spec") and [spec-18-denouement.md](../ideas/spec-18-denouement.md) ("if adding namespace support to
Mimi isn't a big task, we can do that so the tags become more similar"). No idea doc: the design was settled in
conversation and checked against the live database (December 2026). The questions raised while drafting, and their
answers, are collected at the end.*

Namespaced tags already exist in Mimi. They just aren't modelled as namespaces yet. `normalizeTag` keeps the colon, so
`creator:owler` is stored, linked, searched and synced with Hydrus as a single exact string. Rank exclusions already
treat a pattern ending in `:` as a namespace (`repository/rank.ts` `excludedSQL`). In the live database, 1,388 of
1,709 tags have a namespace, so namespaces are how the library is actually organized. What's missing is any way to
**ask about a namespace**: "every creator", "media with no creator tag", "`owler` in any namespace", "which namespaces
exist", or "fold `artist:` into `creator:`".

## Core model

**A tag's namespace is derived from its name; it isn't stored separately.** The stored name stays the one source of
truth, as it is in Hydrus. That keeps the sync's string matching, saved searches, rank data and the wire format
unchanged. The namespace and subtag are computed from the name by one rule, and SQLite keeps both as indexed generated
columns so the rule lives in one place.

**The rule is Hydrus's: split at the first colon.**

- `creator:owler` has namespace `creator` and subtag `owler`.
- `series:nier:automata` has namespace `series` and subtag `nier:automata`. The colons after the first one belong to
  the subtag.
- A name with no colon, or whose first character is the colon (`:)`), has **no namespace**. Its subtag is the whole
  name.

Hydrus splits the same way, so a tag means the same thing on both sides of the sync. The rule has one visible cost:
`2b (nier:automata) (cosplay)` has namespace `2b (nier`. It's in the live data, and Hydrus reads it the same way. That's
a tagging mistake, and the new namespace list makes it easy to spot and fix with an ordinary tag rename.

**Search gains two wildcard forms, and nothing else changes meaning.** `creator:*` matches any tag in a namespace.
`*:owler` matches a subtag in any namespace, or with none. A plain term like `owler` stays an exact match, as it is
today (question 1).

**A namespace can be renamed as a unit.** Renaming `artist` to `creator` renames every `artist:` tag, using the same
rename-or-merge logic as `PUT /tags/:tagName`, so collisions merge.

## Names

`normalizeTag` (`util/tags.ts`) gains two rules, applied after its current ones:

1. **Whitespace around the first colon is removed.** `creator : owler` becomes `creator:owler`. Colons after the first
   one are left alone, because the subtag is free text: `series:honkai: star rail` stays as it is (the live database has
   dozens of these).
2. **Names that would clash with search syntax or the namespace rule are refused (`400`):**
   - an empty subtag (`creator:`), which would read as a rank-exclusion namespace pattern;
   - the name `*`, a name ending in `:*`, or a name starting with `*:`, which would read as wildcards.

   Any other use of `*` is still allowed. The live database has no tags that either rule would refuse.

The Hydrus sync already skips tags that Mimi can't hold (`skippedTags` in `service/hydrusPlanner.ts`), so these new
refusals need no sync change. The planner already groups Hydrus strings by their Mimi form, so if Hydrus has
`creator : owler` and `creator:owler` on one file, both map to the single Mimi tag.

## Data and schema

Migration 6 (`repository/schema.ts`, `CURRENT_VERSION` 5 → 6):

```sql
ALTER TABLE Tags ADD COLUMN namespace TEXT GENERATED ALWAYS AS (
    CASE WHEN instr(name, ':') > 1 THEN substr(name, 1, instr(name, ':') - 1) END) VIRTUAL;
ALTER TABLE Tags ADD COLUMN subtag TEXT GENERATED ALWAYS AS (
    CASE WHEN instr(name, ':') > 1 THEN substr(name, instr(name, ':') + 1) ELSE name END) VIRTUAL;
CREATE INDEX idx_tags_namespace ON Tags(namespace);
CREATE INDEX idx_tags_subtag ON Tags(subtag);
```

`namespace` is NULL for a tag with no namespace. Virtual generated columns can be added with `ALTER TABLE` (SQLite
3.31+; the project's `sqlite3` has 3.52.0), and they can be indexed. Nothing in the app writes them.

The same migration **re-normalizes existing names** under the new whitespace rule. For each tag whose name changes, it
renames the tag, or merges it into an existing tag with that name: links move with `INSERT OR IGNORE` and the old tag is
deleted. Saved-search terms and rank-exclusion patterns are rewritten to the new names. If anything changed, every
user's `RankState.stale` is set to 1. The live database has **no** tags this affects. The step exists so that older
copies and test databases end up in the same state (question 4).

Names the new rules refuse (`creator:`, `x:*`) aren't touched by the migration. They keep working as exact tags. If any
turn up, they can be renamed with `PUT /tags/:tagName`.

## Search

The `tags` parameter on `GET /media` (and so saved searches and rank matchups) accepts two new term forms. Both can be
negated, both can appear in OR groups, and both count toward the 100-term limit.

| Term | Matches a media item that has… | SQL (inside the existing EXISTS) |
|---|---|---|
| `creator:*` | any tag in namespace `creator` | `Tags.namespace = ?` |
| `-creator:*` | no tag in namespace `creator` | `NOT EXISTS …` |
| `*:owler` | `owler`, or `<any namespace>:owler` | `Tags.subtag = ?` |
| `owler` | exactly `owler` (unchanged) | `Tags.name = ?` |

`parseTagTerm` (`util/queryParams.ts`) returns a term with a `kind` (`'tag' | 'namespace' | 'subtag'`) instead of
only a name. The namespace or subtag is normalized like a name: trimmed, whitespace collapsed, lowercased. `*:*` and
`:*` are refused with a `400`. `TagTerm` in `api-types/` changes to match.

**Saved searches** store the terms as written. `unknownTags` (the terms that no longer match anything) reports a
`ns:*` term when no tag has that namespace, and a `*:sub` term when no tag has that subtag. Renaming a tag still
rewrites exact terms (`renameTagInSavedSearches`). Renaming a namespace also rewrites `old:*` terms to `new:*`.

**Rank exclusions** keep their current syntax (`creator:` excludes a namespace). They now read it from the generated
column: a pattern ending in `:` matches `Tags.namespace`. That's the same rule as before, but `excludedSQL` and
`isExcluded` in `rankModel.ts` both get simpler. The two must still agree.

## Routes

Namespaces get their own router at `/namespaces`, not `/tags/namespaces`, which would shadow a tag named `namespaces`.

### `GET /tags?namespace=<ns>`

`GET /tags` gains an optional `namespace` filter: `?namespace=creator` lists the `creator:` tags, and `?namespace=`
(empty) lists the tags with no namespace. The response shape (a sorted array of names) is unchanged. Without the
parameter, it lists every tag, as today.

### `GET /namespaces`

Every namespace in use, sorted by name:

```json
[
  { "namespace": "artist",    "tagCount": 7,   "mediaCount": 25 },
  { "namespace": "character", "tagCount": 581, "mediaCount": 3120 }
]
```

`mediaCount` counts distinct media items (mounted or not, as `GET /tags/:tagName` counts) that have at least one tag in
the namespace. Tags with no namespace aren't listed.

### `PUT /namespaces/:namespace`

Body `{ "name": "<new namespace>" }`. Renames every tag in the namespace in one transaction. Each tag goes through
the same rename-or-merge as `PUT /tags/:tagName`, so links, saved searches and rank data follow it, and a collision
merges into the existing tag. The namespace's rank-exclusion pattern (`old:`) is rewritten to `new:`, or dropped if
`new:` is already excluded.

Answers:

- `200 { "namespace": "creator", "renamed": 1, "merged": 6 }`
- `404` if no tag has the namespace.
- `400` if the new name is empty, contains a colon or `*`, or is the same as the old one once normalized.

Moving tags out of a namespace altogether (`artist:owler` → `owler`) isn't offered (question 3).

## Hydrus

Nothing in the sync changes. Two existing behaviors are worth knowing about at namespace scale:

- A rename in Mimi reaches Hydrus on each affected item's next sync as **delete the old tag from every service that has
  it, add the new one to `pushTagService`** (`hydrusPlanner.ts`). A namespace rename does this for every item in the
  namespace, so the next sync can make hundreds of Hydrus tag edits. This is the intended outcome, since the point is to
  make both sides match. It's worth a dry run first.
- Bulk tag changes don't keep mirrored rows (spec 19, question 10), and namespace renames are bulk changes.

## Edge cases

- **The `2b (nier` namespace.** Real data, and a mistake. The namespace list shows it, and `PUT /tags/:tagName` fixes
  it. Mimi doesn't guess intent.
- **Typo namespaces** (`chacter`, `chracter` in the live data). `PUT /namespaces/chacter { "name": "character" }`
  merges them.
- **Leading colon.** `:)` has no namespace. A name like `:foo:bar` also has no namespace, and its subtag is the whole
  name. Hydrus uses a leading colon to mark an unnamespaced tag that contains a colon. Mimi takes the name as it comes
  and doesn't strip the colon (question 5).
- **Concurrent sync.** `PUT /namespaces/:namespace` runs in one transaction under the same lock as other tag writes, so
  a running sync batch either sees the namespace before the rename or after it.
- **Collections and deletion snapshots** keep their own JSON tag arrays, separate from `Tags`. They aren't namespaced,
  searched or renamed by this spec.

## Worked example: tidying creators

From the live database:

1. `GET /namespaces` lists `artist` (7 tags) next to `creator` (358), plus `chacter` and `chracter` (1 tag each) and
   `2b (nier`.
2. `GET /tags?namespace=artist` shows `artist:animeflux`, `artist:cheshire`, … All seven already exist as `creator:`
   tags.
3. `PUT /namespaces/artist { "name": "creator" }` answers `{ "renamed": 0, "merged": 7 }`: every `artist:` tag merges
   its links into the matching `creator:` tag. (Drafting said 1 and 6. The live check found that `creator:owler` exists
   too.) A namespace with a tag that's new to the target would count it under `renamed`. Users whose rank comparisons
   involved those tags are marked for a rebuild.
4. `PUT /namespaces/chacter { "name": "character" }` and the same for `chracter` fold the typos in.
   `PUT /tags/2b%20(nier%3Aautomata)%20(cosplay) { "name": "character:2b (nier:automata)" }` fixes the stray
   namespace. The tag already exists, so this merges.
5. `GET /media?tags=["-creator:*"]` finds every item with no creator tag, ready to fill in. `tags=[["*:alfie"]]`
   finds both `character:alfie` and `series:alfie`.
6. The next Hydrus sync removes the `artist:` tags from Hydrus and adds the `creator:` ones to the push service, so both
   sides now match.

## Out of scope

- **General wildcards** (`*owl*`, `creator:ow*`). Prefix search is a different index problem and belongs with
  autocomplete.
- **Autocomplete / tag suggestions.**
- **Hydrus display tags** (siblings and parents), still left from spec 16.
- **Namespace presentation** (colors, sort order in the info panel). That's front-end work, and the generated column
  gives it what it needs.
- **Deleting a namespace** (every tag in it). It's possible, but rarely wanted and easy to regret. `DELETE /tags` one
  at a time covers it.

## Acceptance

- `normalizeTag` removes whitespace around the first colon only, and refuses `ns:`, `*`, `…:*` and `*:…` with a `400`.
- After migration 6, `Tags.namespace` and `Tags.subtag` follow the first-colon rule for every tag, including `:)`,
  `series:nier:automata` and names with no colon. Existing tags, links, saved searches and rank data are unchanged on a
  database with no affected names. A tag whose name re-normalizes onto an existing one is merged into it.
- `GET /media` with `creator:*`, `-creator:*`, `*:owler`, and those terms inside OR groups returns the right items, and
  a plain term still matches exactly. `*:*` and `:*` answer `400`.
- Saved searches with wildcard terms run, report `unknownTags` correctly, and follow namespace renames.
- `GET /tags?namespace=` filters correctly, including the empty value. `GET /namespaces` gives correct tag and media
  counts.
- `PUT /namespaces/:namespace` renames and merges in one transaction, reports the counts, rewrites saved-search terms
  and rank-exclusion patterns, marks affected rankings stale, and answers `404` / `400` as described.
- Rank exclusions behave exactly as before.
- The Hydrus planner skips names the new rules refuse, and reports them in `skippedTags`.

## Questions and answers

1. ~~**Bare terms stay exact.**~~ **Answered:** yes. Making `owler` also match `creator:owler` would quietly widen every
   existing search: six bare tags in the live data (`animated`, `monochrome`, `tiefling`, …) also exist as subtags.
   `-owler` would then exclude every namespaced `owler` too. `*:owler` gives the broad match on purpose. I believe
   Hydrus's own search matches an unnamespaced term against namespaced tags, but that isn't verified, and Mimi's search
   doesn't need to copy Hydrus's query language now that it searches its own mirror.
2. ~~**Only `ns:*` and `*:sub` as wildcards.**~~ **Answered:** yes. Both are exact matches on an indexed column.
   Anything looser is autocomplete territory (see Out of scope).
3. ~~**Removing a namespace**~~ (`PUT /namespaces/artist { "name": "" }` → bare tags). **Answered:** not now. It's
   rare, and bare tags are the ones most likely to collide.
4. ~~**Re-normalizing in the migration.**~~ **Answered:** do it in SQL in migration 6 (rename, or merge with
   `INSERT OR IGNORE`, rewrite saved searches and exclusions, mark every ranking stale if anything changed), rather
   than calling services from a migration. It changes nothing in the live database today. The alternative, a migration
   that refuses to run if any name would change, was rejected because it would block startup on another copy.
5. ~~**Hydrus's leading-colon convention.**~~ Hydrus marks an unnamespaced tag that contains a colon with a leading `:`
   (`:2b (nier:automata)`). Should Mimi strip that colon so the subtag reads cleanly? **Answered:** no. Taking names
   exactly as they come keeps the sync a plain string match, and the live Hydrus data has no such tags.
6. ~~**`mediaCount` in `GET /namespaces`.**~~ It's a distinct count over `Media_Tags` per namespace. That's cheap at
   today's size (1,709 tags), but it grows with the library. **Answered:** keep it, since it's what makes the list
   useful for spotting typos.

## Implementation notes

Settled or changed while planning and implementing (see [implementation.md](implementation.md) and
[summary.md](summary.md)):

- **Rank exclusions keep string-prefix matching.** The "Search" section says exclusions read the generated column. They
  don't: a pattern is still a string prefix ending in `:`, so `series:nier:` keeps excluding `series:nier:automata`, as
  the acceptance asks. Only the pattern normalizer changed: it uses the first-colon rule, so `creator : ` is stored as
  `creator:`.
- **`TagTerm` is internal.** It lives in `entity/mediaSearch.ts`, not `api-types/`. Saved searches already go over the
  wire as strings, so no wire type changed for terms. `api-types/tags.ts` gained `NamespaceSummary` and
  `NamespaceRename`.
- **The new name rules apply only to names being created.** Lookups, the source of a rename and deletes only
  normalize, so a legacy name the rules refuse can still be fixed. `PUT /media/:id` also accepts such a name **if the tag
  already exists**. It refuses only a new one, and rolls back any tags made earlier in the same request.
- **`*:` and `a:b:*` are refused as terms**, along with `*`, `*:*` and `:*`. A namespace can't contain a colon, so
  `a:b:*` could never match.
- **Migration 6 also normalizes exclusion patterns on their own** (`creator :` → `creator:`), whether or not a tag has
  them, and marks every ranking stale only if a tag or pattern changed. It has its own copy of the first-colon rule.
- **Live check (2026-12-18, on a copy):** migration 6 changed no names and marked no ranking stale. The namespace counts
  matched planning. `artist` → `creator` took 14 ms and merged all seven tags.
