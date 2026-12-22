# Summary: tag kinds

Built 2026-12-21 from [implementation.md](implementation.md), in one pass without subagents. All 1,352 tests pass
(1,341 before), and both the app and the tests type-check.

## What changed

- **Model** (`service/rankModel.ts`): `DEFAULT_KINDS` (`character`, `person`, `creator`, `artist`, `series`, `copyright`
  as identity, and `meta` and `page` as excluded), `IDENTITY_WEIGHT = 0.25`, `namespaceOf` and `resolveKind`. `isExcluded`
  is gone. `normalizePattern` now rejects a namespace pattern with a colon before the last (`series:nier:`) and a bare
  `:`. `MODEL_VERSION` is 2, so every user rebuilds once.
- **Migration 7** (`repository/schema.ts`): `RankTagRules (userID, pattern, kind)` replaces `RankExclusions`. Existing
  rows move over as `excluded`. A namespace pattern with two colons is logged and dropped.
- **Repository** (`repository/rank.ts`): kind resolution in SQL (`kindJoins` and `kindExpr`). The defaults' `CASE` is
  generated from `DEFAULT_KINDS` and checked at load to contain only lowercase letters, since it's interpolated.
  `rankScoreSQL` computes content mean + 0.25 × identity mean. `getEligibleTags` returns `{ content, identity }` for
  each item. New: rule functions, `getNamespaceTagCounts`, `getUserIDsComparingNamespace`, and `getTagKinds`, which
  tests use to check SQL against TypeScript.
- **Service** (`service/rankService.ts`): replay and recording apply each comparison once per kind
  (`applyBothKinds`). The matchup pool and all of matchmaking use content tags only. `getTagKinds` and `putTagKinds`
  replace the exclusion functions. `GET /rank/tags` adds `kind` and a `kind` filter. `onTagRenamed` now takes the tag
  ID and marks stale each user comparing the tag whose own rules give it a different kind. `onNamespaceRenamed` marks
  stale every user comparing a tag in the new namespace.
- **Routes and types:** `GET` and `PUT /rank/tag-kinds` replace `/rank/exclusions`. `api-types/rank.ts` has
  `TagKind`, `TagRule`, `NamespaceKind` and `TagKinds`, and `TagAffinityView.kind`. `RankExclusions` is gone.
  **The comparison app needs the same change.**
- **Docs:** the README's `/rank` section, routes table and namespace notes.

## Bugs and surprises found while building

- **Python rewrote a file with Windows line endings.** A scripted edit wrote `service/rankModel.ts` with CRLF. It was
  caught by the type check of the next edit and converted back to LF before anything else touched it. Later scripted
  edits read and write with `newline=''`.
- **Two of the new tests expected wrong results, not the code.** Both assumed an identity tag would be learned from a
  comparison where the other image had no identity tags. The identity model correctly skips those, as the spec says.
  The tests now assert that instead, so they double as a check of that rule.
- **The fixture matchup pool collapsed, as the plan predicted.** Only one fixture image kept 3 content tags once
  `series:` became identity and `meta:` excluded. The rank integration tests give three fixtures one extra content tag
  (`smile`) in their own setup. The shared fixtures and the pool rule are unchanged.

## Decisions made while planning

- After a rename, staleness is checked per user, under that user's own rules before and after the rename.
- Two rules for one pattern, after normalizing, are a 400. Before, duplicates were dropped silently.
- `GET /rank/tag-kinds` lists only namespaces with a tag on some media item. Unlike `GET /namespaces`, it leaves out
  namespaces whose tags are all unused.
- `repository/rank.ts` now imports the pure constants from `service/rankModel.ts`. It's the first repository file to
  import from `service/`, but `rankModel` has no database code, so there's no cycle.

## Live check

This ran against a **copy** of `db/media.sqlite3` in the scratchpad, made with `VACUUM INTO`. The live database hasn't
been migrated. It will migrate to version 7 the next time the server starts.

- Migration 7 took 9 ms. Your four exclusions (`meta:`, `page:`, `source:`, `success:`) came over as `excluded`
  rules, and none were dropped.
- `GET /rank/tag-kinds` shows `character`, `creator`, `series`, `person` and `artist` as `default` identity. `title`,
  `collection`, `species`, `rating`, `type` and `vibe` are `fallback` content. Two typo namespaces are still there,
  `chacter` and `chracter`, with one tag each. `2b (nier` is gone, since its tag is on no media.
- **Pool:** 2,500 → 2,413 images with at least 3 eligible tags (this count includes images without a file, so it's a
  little higher than the real pool). The spec estimated 2,424 → 2,299, so the library has grown since then.
- **Speed:** rebuilding every comparison took about 100 ms. Rank scores for all 2,825 media took 65 ms, and a matchup
  about 35 ms.
- **Agreement with star ratings** (Spearman, 2,739 rated items) went from **0.293 to 0.282**. Here is how it depends
  on the identity weight, using the rebuilt affinities:

  | `IDENTITY_WEIGHT` | 0 | 0.1 | **0.25** | 0.5 | 1 | 2 |
  | --- | --- | --- | --- | --- | --- | --- |
  | correlation | 0.240 | 0.261 | **0.282** | 0.294 | 0.289 | 0.266 |

  Content alone gives 0.239 and identity alone gives 0.217. So identity tags carry real signal for your ratings,
  as you suspected about characters. The best weight on this data is near 0.5, which matches the old single model.
  Two caveats: this is in-sample (the same comparisons that trained the model), and all of your history was gathered
  before content-only matchmaking. `IDENTITY_WEIGHT` is read only when scoring, so changing it needs no rebuild.
  It's worth looking at again after a few hundred comparisons under the new matchmaking.

## Follow-ups (not done)

- Add your own `title:` exclusion with `PUT /rank/tag-kinds`, and fix or remove the `chacter:` and `chracter:` typo tags.
- Move the comparison app to `/rank/tag-kinds`.
- Exposing the content and identity scores separately (question 7) would make tuning the weight easier.
