*Drafted by Claude (2026-12-19) for the Mimi front end's tag search bar
([mimi/specs/03-tag-search/spec.md](../../../mimi/specs/03-tag-search/spec.md), "Dependency: tag suggestions in
mimi-api"). No idea doc: the need came up while planning that spec. All questions answered (2026-12-19), see the end.*

The front end is getting a tag search bar with autocomplete. Today the only way to list tags is `GET /tags`, which
returns every tag name as a sorted `string[]`: no filter, no limit and no counts. `GET /tags/:tagName` gives one tag's
count. An autocomplete built on that has to download every tag and can only order suggestions alphabetically. Tag
autocomplete is useful mainly because it puts the most-used tags first, and the tag list grows with the Hydrus mirror.

## Core model

**Suggestions are a filtered, counted, ordered view of the tag list, chosen by the server.** `GET /tags` gains a
`search` parameter. With it, the route answers the best `count` tags whose name contains the text, each with how many
media items it would find. The client shows them in the order given and doesn't re-sort.

**The count is what a search would find.** A suggestion's `count` is the number of media items with the tag that
`GET /media?tags=["<tag>"]` would return right now: items with a file under the file-source rule (mounted, or loaned
while a Hydrus connection exists, `mediaQueryParts` in `repository/media.ts`). That is deliberately not the number
`GET /tags/:tagName` gives, which counts every linked item, mounted or not (question 1).

**Wildcards stay client-side.** `ns:*` and `*:sub` are search syntax, not tags. The front end gets namespaces from
`GET /namespaces` and builds those suggestions itself. In `search`, `*` and a leading `-` are plain characters.

## Route

### `GET /tags?search=<text>&count=<n>`

```json
[
  { "name": "elf", "count": 212 },
  { "name": "elf ears", "count": 40 },
  { "name": "character:elf queen", "count": 3 }
]
```

- **`search`**: normalized like a tag name (`normalizeName`: trimmed, whitespace collapsed, lowercased, whitespace
  around the first colon removed), then matched as a **substring** of each tag's name. Since stored names are already
  normalized, the match is exact and case-insensitive in effect. It uses `instr`, not `LIKE`, so `%`, `_` and `\` in
  the text need no escaping. Empty after normalization, or given more than once, gets `400` (question 3).
- **`count`**: how many suggestions, 1 to 100, default 10. Anything else gets `400`, like `count` on other routes.
- **`namespace`**: combines with `search` as it does today. `?namespace=creator&search=ow` searches only the
  `creator:` tags; `?namespace=&search=ow` only the tags with no namespace. The text still matches against the whole
  name, so `?namespace=creator&search=creator:ow` works too.
- **Without `search`**, `GET /tags` is unchanged: every name (or every name in `namespace`) as a sorted `string[]`.
  `count` without `search` gets `400`. `etc/media-tagger.html` uses the plain list, so its shape stays (question 4).
- Authentication as for the other `/tags` routes.

### Order

Three tiers, best first, then by `count` descending, then by name:

1. The name starts with the text (`elf` → `elf`, `elf ears`).
2. The tag has a namespace and its **subtag** starts with the text (`owler` → `creator:owler`). This is what lets a
   user find namespaced tags without knowing the namespace.
3. The name contains the text anywhere else (`elf` → `character:elf queen`, `bookshelf`).

Tags with a `count` of 0 are left out: no media with a file has them, so picking one would find nothing. That
includes tags only on unmounted media, and tags only on loaned media while Hydrus is disconnected (question 2).

### Query sketch

```sql
SELECT Tags.name, COUNT(DISTINCT Media.id) AS count,
       CASE WHEN substr(Tags.name, 1, length(:text)) = :text THEN 0
            WHEN Tags.namespace IS NOT NULL AND substr(Tags.subtag, 1, length(:text)) = :text THEN 1
            ELSE 2 END AS tier
FROM Tags
JOIN Media_Tags ON Media_Tags.tagID = Tags.id
JOIN Media ON Media.id = Media_Tags.mediaID
LEFT JOIN <HydrusFiles, as mediaQueryParts joins it>
WHERE instr(Tags.name, :text) > 0 AND <media with a file> [AND <namespace filter, as getTagNames>]
GROUP BY Tags.id
ORDER BY tier, count DESC, Tags.name
LIMIT :count
```

`<media with a file>` is the same condition `mediaQueryParts` puts first in its `WHERE` (mounted, or loaned and in
Hydrus while `hydrusActive`). With inner joins and that condition in the `WHERE`, a tag with no such media has no rows
and drops out on its own. The condition should come from one shared helper in `repository/media.ts`, not a copy, so the two counts can't drift.

No schema change. `Tags.namespace` and `Tags.subtag` (migration 6) already exist. A substring match can't use an index,
so every tag is scanned, and every link of the matched tags is counted. At the live database's size (1,709 tags) that
should be a few milliseconds. The acceptance asks for a timing check on a copy of the live database with a one-letter
search, the worst case.

## Types

`api-types/tags.ts` gains:

```ts
/* GET /tags?search=: one suggested tag and how many media items with a file have it. */
export interface TagSuggestion {
    name: string;
    count: number;
}
```

## Edge cases

- **A one-letter search** matches most tags. It's still capped at `count` results, but the database counts links for
  every match before ordering. This is the case the timing check covers.
- **Text with a colon** (`creator:ow`): tier 1 handles it as a plain prefix. Tier 2 only applies to the subtag, so
  `creator:ow` doesn't also match subtags that start with `creator:ow`.
- **Legacy names** that new tags can't have (a leading `-`, `x:*`) can still be suggested if they match. They're real
  tags and searchable as exact terms.
- **No Hydrus connection:** loaned items don't count, the same as `GET /media`, so counts drop while Hydrus is down.
- **Concurrent writes:** a read, so it sees the tags as they were before or after a running write, as `GET /tags`
  does.

## Worked example

The front end's search bar, while a user types:

1. The user types `el`. After the debounce, the front end sends `GET /tags?search=el&count=10` and gets `elf (212)`,
   `elf ears (40)`, `eldritch (6)` (tier 1, by count), then `character:elf queen (3)`, then `jewelry (31)`,
   `bookshelf (9)`, ordered by count within tier 3.
2. They type `-owl`. The front end strips the `-` and sends `search=owl`: `owl (14)` (tier 1), then
   `creator:owler (88)` (tier 2), then `growl (2)`. The user picks `creator:owler`, and the chip becomes
   `-creator:owler`.
3. They type `Creator : Ow`. The server normalizes it to `creator:ow` and answers `creator:owler (88)`.
4. With Hydrus down, the same request still answers, with counts that leave out loaned items, matching what
   `GET /media` would return at that moment.

## Testing

Integration tests (`test/integration`), against a seeded database:

- Matching: substring anywhere; normalization of the text (case, spaces, `Creator : Ow`); `%`, `_` and `*` matched
  literally.
- Order: the three tiers, count within a tier, then name.
- Left out: a tag with no links, a tag only on unmounted media, and a tag only on loaned media while disconnected
  (it comes back once connected).
- Counts: an unmounted item isn't counted; a loaned item is counted only while a connection is active, matching
  `GET /media`'s `total` for the same single tag.
- `namespace` with `search`, including the empty namespace.
- `count`: default 10, the 1 and 100 bounds, `400` for 0, 101, non-numbers and repeats; `400` for an empty `search` and
  for `count` without `search`.
- `GET /tags` without `search` is unchanged.

## Out of scope

- **Wildcard suggestions** (`ns:*`, `*:sub`): the front end builds them from `GET /namespaces`.
- **Fuzzy or typo-tolerant matching**, and matching Hydrus siblings or parents.
- **Per-user ordering** (by the caller's rank affinity, say). It could come later as an option.
- **Counts on the plain `GET /tags` list.**
- **Most-used tags for an empty box** (suggestions on focus, before typing). Allowing an empty `search` later would
  give it, with the same ordering.
- **Suggesting unused tags** (count 0). A future tag editor, suggesting existing tags to add, will want them. It
  can add an option then (for example `?unused=true`).

## Acceptance

- `GET /tags?search=` returns up to `count` `{ name, count }` objects, matched, ordered and counted as above.
- `count` per tag equals `total` from `GET /media?tags=["<name>"]` for the same tag, with and without a Hydrus
  connection.
- The "has a file" condition is shared with `mediaQueryParts`, not duplicated.
- `GET /tags` without `search` returns exactly what it does today.
- `TagSuggestion` is exported from `@mimi/api-types`.
- The README's `/tags` section and endpoint table document the parameter.
- A one-letter search on a copy of the live database finishes in well under 50 ms (measured and noted in the summary).

## Questions and answers (all answered 2026-12-19)

1. ~~**What `count` counts.**~~ **Answered (2026-12-19):** media items with a file under the file-source rule.
   Unmounted rows (and loaned rows while Hydrus is disconnected) aren't counted, so the number beside a suggestion is
   what the search finds. `GET /tags/:tagName` keeps its current meaning; changing it isn't part of this spec.
2. ~~**Tags with a count of 0.**~~ **Answered (2026-12-19):** leave them out. A suggestion that finds nothing is
   noise in a search bar. When a future feature (such as a tag editor) needs unused tags, it adds an option for them.
3. ~~**An empty `search`.**~~ **Answered (2026-12-19):** `400`. This is about the request (`?search=`, or text that
   is empty once normalized), not the front end's input: the front end sends nothing while its box is blank or holds
   only `-`. Switching to the plain list on an empty value would surprise a client mid-typing. If a "most-used tags
   on focus" list is wanted later, an empty `search` can be allowed to mean "every tag" without breaking anything.
4. ~~**One route that changes shape.**~~ **Answered (2026-12-19):** keep it on `GET /tags`, as `namespace` already
   is. It answers `string[]` without `search` and `{ name, count }` objects with it, and the README documents both.
   `/tags/suggest` would be `GET /tags/:tagName` for a tag named `suggest`, and a new top-level route would split the
   tag API.

## Implementation notes

Settled while planning and implementing (see [implementation.md](implementation.md) and [summary.md](summary.md)):

- **The query filters tags first.** A `MATERIALIZED` CTE picks the matching tags, and only their links are counted,
  rather than joining every link and filtering afterwards. On the live data the slowest case (a one-letter search)
  went from about 22 ms to 17 ms, with identical results.
- **`COUNT(*)`, not `COUNT(DISTINCT …)`.** `Media_Tags` is keyed on `(mediaID, tagID)` and `HydrusFiles` on `mediaID`,
  so each link joins to at most one row.
- **One "has a file" condition.** `HAS_FILE_SQL` in `repository/media.ts` is used by `mediaQueryParts` and by
  `suggestTags`, and a test checks that a suggestion's `count` equals `GET /media`'s `total` for the same tag.
- **`400` messages:** `search must be a single string`, `search can't be empty`,
  `count must be a whole number from 1 to 100`, `count needs search`. `count` on `GET /tags` used to be ignored.
