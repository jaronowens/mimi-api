# Summary: matchmaking exposure

Built 2026-12-20 from [spec.md](spec.md) and [implementation.md](implementation.md), in one pass with no subagents.

## What changed

- **`service/rankModel.ts`:** added the constants `EXPOSURE_WEIGHT = 0.5` and `MIN_TAG_MEDIA = 3`. The
  `MODEL_VERSION` comment now says matchmaking constants need no bump.
- **`repository/rank.ts`:**
  - `getExposure(db, userID)` gives each compared media item's count of the user's comparisons.
  - `getTagMediaCounts(db, tagIDs)` gives each tag's media count across the library, chunked.
- **`service/rankService.ts` (`getMatchup`):**
  - Anchor and opponent scores are divided by `1 + EXPOSURE_WEIGHT × exposure`.
  - Uncertainty is the mean σ² with tags on fewer than 3 media counted as 0.
  - The last resort orders anchors by the new anchor score.
  - `MatchupOptions` gains `exposureWeight` and `minTagMedia`, so tests can turn either rule off.
- **Tests:** three new tests in `test/unit/rankService.test.ts`:
  - Exposure prefers less-compared media, and undo removes exposure.
  - Exposure lowers an opponent's score.
  - Rare tags count as no uncertainty, for both anchor and opponent.

  All 1,341 tests pass, including the existing check that matchmaking learns a deciding tag faster than random pairs.
- **README:** the `GET /rank/matchup` description mentions both rules.
- **No schema change and no `MODEL_VERSION` bump.** Affinities and rank scores are untouched.

## Bug found and fixed while building

**The spec's rare-tag rule would have favored rare-tagged opponents.** The draft left non-informative tags *out* of the
σ² means. In the opponent score, that meant an opponent whose tags were all rare was scored on the anchor's tags alone,
so it matched the best possible opponent while its own tags could teach nothing. The new rare-tag test exposed it.
Rare tags now count as 0 in the mean instead, so an image's uncertainty falls with its share of rare tags. The spec's
rules, worked example and Implementation notes were updated to match.

## Live check

The check ran on a copy of the database, with Hydrus treated as online and `rating=1-5`, for 20 matchups without
answering any:

| | Images with 5+ comparisons | Never compared | Most comparisons on one image |
| --- | --- | --- | --- |
| Spec 15 rules | 12 of 40 | 15 of 40 | 14 |
| Spec 24 rules | 0 of 40 | 38 of 40 | 2 |

This meets the spec's acceptance criterion.

## Not covered

- The last-resort ordering has no dedicated test. It uses the same `anchorScore` as the regular tries.
- `chances` is still inflated from the old `/highly-rated` run (out of scope, see the spec).
