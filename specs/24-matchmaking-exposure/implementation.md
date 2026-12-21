# Implementation plan: matchmaking exposure

Plan for [spec.md](spec.md). Drafted 2026-12-20. The spec's questions are all answered, and nothing in it needed
clarifying. It's small enough to build in one pass without subagents.

## Tasks

1. **Constants** (`service/rankModel.ts`): add `EXPOSURE_WEIGHT = 0.5` and `MIN_TAG_MEDIA = 3` next to the other
   matchmaking constants. Reword the `MODEL_VERSION` comment so it covers model constants only, and say matchmaking
   constants need no bump.
2. **Repository** (`repository/rank.ts`):
   - `getExposure(db, userID)`: a `Map<mediaID, count>` of the user's comparisons, counting both sides.
   - `getTagMediaCounts(db, tagIDs)`: a `Map<tagID, media count>`, chunked like `getEligibleTags`.
3. **Service** (`service/rankService.ts`, `getMatchup`):
   - `MatchupOptions` gains `exposureWeight` and `minTagMedia`, so tests can turn either change off (weight 0,
     minimum 0).
   - Load exposure and the pool's tag counts once per call.
   - `informative(id)`: the item's eligible tags on at least `minTagMedia` media.
   - `factor(id) = 1 + exposureWeight × exposure(id)`.
   - Anchor score: `meanSigmaSq(informative tags) / factor`. Opponent score: `(1 − |2p − 1|) ×
     meanSigmaSq(non-shared informative tags) / factor(opponent)`. `p`, `teachable` and the pool stay on every
     eligible tag.
   - `lastResort` sorts anchors by the anchor score.
4. **Tests** (`test/unit/rankService.test.ts`, `getMatchup`): one test for each Testing bullet in the spec. The
   existing tests must keep passing, including the "learns a deciding tag" comparison against random pairs.
5. **Docs:** add a summary.md. Check whether the README describes matchmaking, and update it if it does.
6. **Live check:** after the build, look at the next 20 matchups on the live data. The spec's acceptance says none of
   them should be an image that already has 5 or more comparisons.
