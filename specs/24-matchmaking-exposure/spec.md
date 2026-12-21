*Drafted by Claude (2026-12-20) from [ranker-v1.md](../ideas/ranker-v1.md): the user's notes on testing the ranker, and
the data findings added to it the same day. The direction was agreed in conversation (2026-12-20). All questions
answered, see the end.*

Matchmaking (`getMatchup` in `service/rankService.ts`, [spec 15](../15-tag-ranking/claude-spec.md#matchmaking)) shows
the same few dozen images over and over. In testing, the user started answering differently because of the repetition:
voting for the image they kept passing on, or against the one that had won six times. That puts bias into the
comparisons, which are the model's only source of truth.

The cause is in how anchors are picked. An anchor is the image whose eligible tags have the highest mean σ², chosen from
a sample of 200. In the live data (570 comparisons, about 2,400 images in the pool):

- **σ barely moves.** A tag starts at σ 8.33. The most-compared tag (`breasts`, 135 comparisons) is at 5.13, and tags
  with 6–15 comparisons average 7.89. So comparing an image hardly lowers its anchor score, and the anchor ranking
  stays almost the same from one matchup to the next. The 20-matchup cooldown is the only thing that rotates it.
- **Rare tags set the order.** Because the score is a mean, what counts is the share of rare tags, not the number of
  tags. Appearances correlate with rare-tag share (+0.34) but not with tag count (−0.04). `/media/1122` has 4 uncommon
  tags and is the #1 anchor, with 14 comparisons, the most in the pool. `/media/1906` has 8 single-use
  `character:` tags, has lost all 13 of its comparisons, and is still #2.

This spec changes how anchors and opponents are scored. It doesn't change the model: affinities, rank scores,
`/rank/tags`, agreement and `MODEL_VERSION` are untouched, and nothing needs a rebuild.

## Core model

**The model learns about tags, not images, so it never needs a specific image again.** Any image that has a tag
teaches that tag. Avoiding images that have already been compared costs almost no information, while showing them
again costs answer quality. So matchmaking should weigh how often an image has been compared, as well as how
uncertain its tags are.

**Two changes to scoring:**

1. **Exposure factor.** An image's `exposure` is the number of the user's comparisons it's in (either side, any
   result). Both the anchor score and the opponent score are divided by `1 + EXPOSURE_WEIGHT × exposure`.
2. **Rare tags count as no uncertainty.** A tag is *informative* if it's on at least `MIN_TAG_MEDIA` (3) media in the
   library. A tag on one or two images works like an ID for those images: learning it says nothing about the rest of
   the library, yet its untouched σ raises the anchor score. The σ² terms in both scores are the mean over **all**
   the tags in question, with each non-informative tag counting as **0**. So an image's uncertainty falls with its
   share of rare tags. Everything else keeps using every eligible tag: the win prediction `p`, the teachable check,
   the pool's 3-tag minimum, and the model's updates. (Changed while building; see Implementation notes.)

## Rules

Changes from spec 15's matchmaking are in **bold**.

- **Anchor score:** mean σ² of the image's eligible tags, **non-informative tags counting as 0**, **divided by the
  exposure factor**. An image with no informative tags scores 0. It can still be picked as an opponent, by
  exploration, or by the last resort.
- **Opponent score:** `(1 − |2p − 1|) × mean σ² of the non-shared tags of both sides`, **non-informative tags counting
  as 0**, **divided by the opponent's exposure factor**. `p` uses the same non-shared eligible tags at their real
  values.
- **Last resort:** anchors are tried in order of **anchor score** (today: raw mean σ²).
- Unchanged: the pool, exploration (ε = 0.1), sample sizes (200 and 50), the 20-matchup in-memory cooldown, the 5
  tries, the teachable check, never repeating a compared pair, the random left/right order, and the
  `winProbability` returned.

### Constants

In `service/rankModel.ts`, with the other matchmaking constants:

| Constant | Value | Meaning |
| --- | --- | --- |
| `EXPOSURE_WEIGHT` | 0.5 | How fast an image's scores fall with each comparison it's in. One comparison scores ×0.67, two ×0.5, fourteen ×0.13. |
| `MIN_TAG_MEDIA` | 3 | Media a tag must be on to count toward uncertainty. |

`rankModel.ts` says "Changing any model constant must bump MODEL_VERSION". That comment should say it covers the
model constants only. Matchmaking constants are read at matchup time and never stored, so changing them needs no
rebuild.

## Design sketch

- **Exposure counts:** one query per matchup, giving a map of the user's compared media to their counts:
  `SELECT mediaID, COUNT(*) FROM (SELECT leftMediaID AS mediaID FROM Comparisons WHERE userID = ? UNION ALL SELECT
  rightMediaID FROM Comparisons WHERE userID = ?) GROUP BY mediaID`. `idx_comparisons_user` covers the filter. Media
  that aren't in the map have exposure 0.
- **Tag media counts:** `SELECT tagID, COUNT(*) FROM Media_Tags WHERE tagID IN (…) GROUP BY tagID` over the pool's
  tags, chunked like `getEligibleTags`. `idx_media_tags_tagID` covers it. Counted over the whole library, not the
  pool, so a tag's status doesn't change with the filters (question 3).
- `meanSigmaSq` stays as it is. The service's `uncertainty(tags)` is `meanSigmaSq(informative) × informative / all`,
  which is the same as the mean with the rare tags at 0.
- `MatchupOptions` already lets tests fix the random source. The new constants should be overridable the same way, so
  tests can turn each change off.

## Edge cases

- **Every image has been compared.** The exposure factor then trades off against σ: an image compared twice needs
  about 1.25 times the uncertainty of one compared once to win (2.0 / 1.5). Matchups keep rotating instead of
  stopping.
- **An image whose tags are all rare** gets anchor score 0. As an opponent, its tags pull the mean down, so it loses
  to any opponent whose tags can still be learned. Exploration and the last resort can still pick it. That's
  intended: comparing it teaches only its own tags.
- **Small pools** (≤ 200 images) behave the same way. The sample is the whole pool, and exposure keeps the top
  from repeating.
- **A tag's count crosses 3** when it's tagged on more media, and its images' scores change at the next matchup.
  Nothing is stored, so there's nothing to update.
- **Undo** (`DELETE /rank/comparisons/latest`) lowers exposure at once, since counts are read from `Comparisons`.
- **Skipped matchups** don't count toward exposure. Only stored comparisons do. The cooldown still covers a skipped
  image for 20 matchups.

## Worked example

From the live data (user 1, 2026-12-20), scored with this spec's constants:

| Image | Mean σ² (rare tags at 0) | Exposure | Today's anchor rank | New anchor score | New rank |
| --- | --- | --- | --- | --- | --- |
| `/media/1122` | 42.0 | 14 | 1 | 5.2 | 2420 of 2424 |
| `/media/1906` | 34.9 | 13 | 2 | 4.7 | 2421 |
| `/media/384` | 51.0 | 12 | 24 | 7.3 | 2412 |
| `/media/933` | 53.8 | 0 | not in the top 15 | 53.8 | 1 |

1. Today, any sample of 200 that includes `/media/1122` while it's off cooldown makes it the anchor. It has been in 14
   comparisons.
2. With this spec, its score of 5.2 puts it behind every uncompared image. All 200 of the new top 200 have never been
   compared, and 1,780 such images are left in the pool.
3. Taking the best of a 200-image sample now lands in the top few percent of about 1,780 fresh images. Repeats stop
   until the pool's uncompared images run low. After that, exposure and σ trade off as described in Edge cases.
4. The tags that `/media/1122` would have taught (`summoning`, `series:corruption of champions`, …) still get learned
   through any other image that carries them.

## Testing

- With exposure on and everything else equal, the less-compared image is chosen as anchor.
- With exposure off (weight 0), behavior matches today's. The existing matchmaking tests keep passing with the new
  constants turned off.
- An image whose only uncertain tags are on fewer than 3 media loses to one with informative uncertain tags, both as
  anchor and as opponent.
- The opponent score falls with the opponent's exposure.
- The last resort tries anchors in anchor-score order.
- Undoing a comparison lowers exposure on the next matchup.

## Out of scope

- **Tag kinds** (content versus identity tags such as `character:` and `creator:`): [spec 25](../25-tag-kinds/spec.md).
  It changes which tags count toward matchmaking at all, and most rare tags are identity tags.
- **Resetting `chances`, `views` and `picks`.** The old `/highly-rated` run inflated them, and the counters can only go
  up (`inc` in `PATCH /user/media`). That's a user-data change, to be handled separately.
- **Changing how fast σ drops.** The slow drop reflects what the evidence actually supports: one comparison between
  two heavily tagged images says little about any single tag.

## Acceptance

- `GET /rank/matchup` divides both scores by `1 + EXPOSURE_WEIGHT × exposure`, where exposure counts the user's stored
  comparisons.
- The σ² terms use only tags on at least `MIN_TAG_MEDIA` media in the library. `p`, the teachable check and the pool
  minimum are unchanged.
- The last resort orders anchors by anchor score.
- No change to affinities, rank scores, `/rank/tags`, `/rank/agreement`, the schema or `MODEL_VERSION`.
- On the live data, the next 20 matchups contain no image that already has 5 or more comparisons.

## Questions and answers (all answered 2026-12-20)

1. ~~**Should the exposure factor apply to opponents as well as anchors?**~~ **Answered:** Yes. Both the anchor and the opponent score are divided by the exposure factor.
2. ~~**`EXPOSURE_WEIGHT` = 0.5?**~~ **Answered:** Yes, 0.5.
3. ~~**Count a tag's media across the whole library, or only within the pool?**~~ **Answered:** The whole library.
4. ~~**Choose anchors with weighted randomness instead of always the best of the sample?**~~ **Answered:** Not now. Revisit after spec 25 if anchors are still bunched.
5. ~~**Lengthen the 20-matchup cooldown?**~~ **Answered:** No. The cooldown stays at 20.
6. ~~**Should skipped matchups count toward exposure?**~~ **Answered:** No. The user rarely skips, which is how the bias in their answers became noticeable. Only stored comparisons count.

## Implementation notes

Built 2026-12-20. See [implementation.md](implementation.md) and [summary.md](summary.md).

- **Rare tags count as 0 instead of being left out.** The first draft left non-informative tags out of the σ² means.
  The tests showed a flaw in that: when an anchor met an opponent whose tags were all rare, only the anchor's tags
  were left in the mean, so that opponent scored as well as the best possible one, and its unlearnable tags cost it
  nothing. Counting rare tags as 0 keeps them in the mean, so an image's uncertainty falls with its share of rare
  tags, which is what drove the repeats in the live data. Anchor rankings barely change (`/media/1122` goes from 7.0
  to 5.2), and rare-tagged opponents now lose to learnable ones.
- **Live check (on a copy of the database, Hydrus online, `rating=1-5`, 20 matchups without answers):** under spec 15's
  rules, 12 of the 40 images shown had 5 or more comparisons (the most had 14), and 15 had never been compared. Under
  this spec, none had 5 or more (the most had 2), and 38 had never been compared.
- The last-resort ordering isn't covered by its own test. It's the same `anchorScore` function the tries use, and it
  only runs when every try fails.
