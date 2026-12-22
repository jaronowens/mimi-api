# Implementation plan: tag kinds

Plan for [spec.md](spec.md). Drafted 2026-12-21. The spec's questions are all answered. The calls made while planning
are under "Decisions made in planning" at the end; none of them change what the spec promises. It's one connected change
to the ranking code, so it's built in one pass without subagents.

## Approach

**One definition of a kind, in two languages, as today.** Rank scores are sorted in SQL (`GET /media?sort=rank`), so
kind resolution has to exist in SQL. Some hooks need it in TypeScript. As with `isExcluded` and `excludedSQL` today, the
two are kept in step, and a test checks that they agree on a list of tag names. The default table exists once, in
`service/rankModel.ts`. The SQL `CASE` for the defaults is generated from it, as fixed text with no request data.

**Eligible tags carry their kind.** `getEligibleTags` returns `{ content, identity }` tag-ID lists for each media item,
in place of one list, so replay, recording, matchmaking and the pool each take the list they need. Excluded tags are
left out, as now.

## Tasks

1. **Model** (`service/rankModel.ts`):
   - `type TagKind = 'content' | 'identity' | 'excluded'`, `TAG_KINDS`.
   - `DEFAULT_KINDS: Record<string, TagKind>`: `character`, `person`, `creator`, `artist`, `series`, `copyright` →
     `identity`; `meta`, `page` → `excluded`.
   - `IDENTITY_WEIGHT = 0.25`, with a comment that it's read only when scoring, so changing it needs no bump.
   - `MODEL_VERSION = 2`. Extend the comment: changing `DEFAULT_KINDS` needs a bump.
   - `MAX_EXCLUSIONS` becomes `MAX_TAG_RULES` (200).
   - `namespaceOf(name)`: the text before the first colon when the colon isn't the first character, else `null`. This
     is the same rule as the generated `Tags.namespace` column (migration 6).
   - `resolveKind(name, rules: Map<pattern, kind>)`: exact rule → `namespace:` rule → `DEFAULT_KINDS` → `content`.
     It replaces `isExcluded`.
   - `normalizePattern` is unchanged. A new `isNamespacePattern(p)` (ends in `:`) and a 400 in the service for a
     namespace pattern with more than one colon, or with nothing before the colon.
   - `splitByKind(tagIDs, kindOf)`, if it helps the service. Otherwise this is done where the tags are read.
   - The comment on `normalizePattern` that mentions `series:nier:` is rewritten for the new rule.

2. **Migration 7** (`repository/schema.ts`), with `CURRENT_VERSION` = 7:
   - `CREATE TABLE RankTagRules (userID … REFERENCES Users(id), pattern TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind
     IN ('content', 'identity', 'excluded')), PRIMARY KEY (userID, pattern))`.
   - Copy every `RankExclusions` row with kind `excluded`, except namespace patterns with more than one colon, which are
     logged (`console.log` with user and pattern) and dropped.
   - `DROP TABLE RankExclusions`.
   - Update the comments in migration 1 that describe `RankExclusions`, pointing to migration 7. `renormalizeFirstColon`
     (migration 6) keeps naming `RankExclusions`, because it runs before 7 and the table exists then.
   - No `UPDATE RankState`: the `MODEL_VERSION` bump already makes every user rebuild.

3. **Repository** (`repository/rank.ts`):
   - `kindSQL(nameExpr, namespaceExpr)`: a `COALESCE` of the exact-rule lookup, the namespace-rule lookup
     (`pattern = namespace || ':'`), the generated defaults `CASE`, and `'content'`. It binds the user twice. Both
     lookups hit the primary key.
   - `rankScoreSQL`: one inner query over the item's tags with their kind and `COALESCE(mu, 0)`, excluded tags left out,
     then `contentMean + IDENTITY_WEIGHT × identityMean`. A kind with no tags gives 0, and the whole score is `NULL` when
     no non-excluded tag has an affinity, as today. `rankScoreParams` grows to match. `GET /media`, `GET /media/:id`
     and `GET /rank/agreement` pick it up without changes.
   - `getEligibleTags` returns `Map<mediaID, { content: number[], identity: number[] }>`, using `kindSQL`.
   - `listAffinities` adds `kind` to each row, takes an optional kind filter, and leaves excluded tags out, as now.
   - `getRules`, `replaceRules` and `renameRulePattern` replace the three exclusion functions. `renameRulePattern` keeps
     the rule's kind, and keeps the user's existing rule when both names already have one.
   - `getNamespaceTagCounts()`: each namespace (with `NULL` for general tags) and how many of its tags are on at least
     one media item. Namespaces with none are left out.
   - `deleteRankDataForUser` names `RankTagRules`.
   - `getUserIDsComparingNamespace(namespace)`, for the namespace-rename hook.

4. **Service** (`service/rankService.ts`):
   - **Replay and recording:** `applyComparison` runs once on the content lists and once on the identity lists.
     `recordComparison` writes the union of the changed tags.
   - **Pool:** at least `MIN_POOL_TAGS` content tags. `tagsOf` returns content tags, so teachability, uncertainty,
     `p` and `winProbability` all use the content model with no other change. `getTagMediaCounts` is read for content
     tags only.
   - **`GET /rank/tag-kinds`** (`getTagKinds`): `{ rules, namespaces }`. Each namespace's `kind` and `source` comes
     from a namespace rule (`rule`), `DEFAULT_KINDS` or the general-tags row (`default`), or neither (`fallback`).
     Exact-tag rules appear in `rules` but don't change a namespace's row.
   - **`PUT /rank/tag-kinds`** (`putTagKinds`): `parseBody(body, ['rules'])`. Each rule is checked with
     `parseBody(rule, ['pattern', 'kind'])`, then the pattern is normalized and its kind checked. A duplicate after
     normalizing, a bad namespace pattern or more than 200 rules gives a 400. Then the rules are replaced and the
     user's affinities rebuilt in one transaction.
   - **`GET /rank/tags`:** each item gains `kind`. `kind=content|identity` filters, and anything else gives a 400.
   - **Hooks:**
     - `onTagRenamed(db, tagID, oldName, newName)`: rewrite exact rules, then mark stale each user with a comparison
       involving the tag whose kind for it changes under their own rules (`resolveKind` before and after). The caller
       in `tagService.ts` passes the tag's ID.
     - `onNamespaceRenamed`: rewrite `old:` rules, as now, and mark stale every user with a comparison involving a tag
       now in the new namespace.
     - `beforeTagMerged` and `beforeTagDeleted` keep their behavior, with renamed repository calls.
   - Remove `getRankExclusions` and `putRankExclusions`.

5. **Routes and types:**
   - `routes/rank.ts`: `GET` and `PUT /tag-kinds` replace `/exclusions`. Update the header comment.
   - `api-types/rank.ts`: `TagKind`, `TagRule`, `TagKinds` (`{ rules, namespaces }`) and
     `NamespaceKind` (`{ namespace, kind, source, tags }`). `TagAffinityView` gains `kind`. `RankExclusions` goes.
     `entity/rank.ts` re-exports the new types.

6. **Tests:**
   - `test/unit/rankModel.test.ts`: `resolveKind` for each spec Testing bullet (exact beats namespace, rule beats
     default, default beats fallback, unknown namespace is content, `series:` covers `series:nier:automata`, and with
     no rules `meta:` and `page:` are excluded). Replace the `isExcluded` tests.
   - `test/unit/rankService.test.ts`:
     - A comparison updates content and identity tags in separate calls: compare with a joint update to show content
       tags never share an update with identity tags.
     - One side with no identity tags leaves every identity tag unchanged, and likewise for content.
     - Rank score equals content mean + 0.25 × identity mean, and `null` only when neither kind has an affinity.
     - The pool needs 3 content tags, and a pair that differs only in identity tags isn't teachable.
     - `PUT /rank/tag-kinds` validation, including `series:nier:` (400) and `series:nier:automata` (accepted).
     - SQL and TypeScript kinds agree on a list of names, rules and defaults.
     - Rename hooks: a rename that changes a tag's kind marks the right users stale, and one that doesn't, doesn't.
   - `test/unit/schema.test.ts`: migration 7 moves rows with kind `excluded`, and drops and logs `series:nier:`.
   - `test/integration/rank.test.ts` and `namespaces.test.ts`: move from `/rank/exclusions` to `/rank/tag-kinds`. Add
     a `GET /rank/tag-kinds` test for the three sources and for a namespace whose only tag is on no media.
   - **Expected breakage:** the `meta:*` pool test in `rank.test.ts` will 409. `meta:` is now excluded by default, so
     only one `meta:` fixture image keeps 3 content tags. The test is about wildcard filtering, not exclusions, so it
     should give the user a `meta: → content` rule first. Other matchup tests that rely on `series:` tags counting
     toward the pool may need the same treatment. Check each failure rather than loosening the pool rule.

7. **Docs:** README's `/rank` section and routes table (`/rank/tag-kinds`, kinds, the default table, the rank score
   formula). The namespace section (line ~225 and ~257) talks about "rank exclusions": update to "rank tag rules". Then
   write summary.md.

8. **Live check**, after the build, against the live database:
   - Your four exclusions are now `excluded` rules, and `GET /rank/tag-kinds` shows `character` as `default`
     identity and `title` as `fallback` content (until you add your own `title:` rule).
   - The pool shrinks to about 2,299 images, as the spec says.
   - `GET /rank/agreement` correlation before and after, as a first read on whether the split helps. Record both in
     summary.md.

## Decisions made in planning

- **Stale marking on a tag rename is per user.** The spec says to mark stale the users with a comparison involving the
  tag "if its kind changes for any user." This plan checks each such user against their own rules, so a rename that only
  changes the kind for Alice doesn't rebuild Bob. That's the narrower reading. Both are correct, and this one does less
  work.
- **A namespace pattern must have something before its colon.** `:` alone can't match anything, since the namespace
  column is `NULL` for a name that starts with a colon. It's a 400, along with `series:nier:`.
- **Duplicate patterns are a 400**, as the spec says. Today `PUT /rank/exclusions` silently drops duplicates. That
  matters because two rules for one pattern can now disagree on kind.
- **The comparison app needs updating.** `api-types/rank.ts` is shared with the front end, and `/rank/exclusions` is
  gone. That's the spec's decision (question 4). It's noted here so it isn't a surprise.
