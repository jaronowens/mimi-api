*Observed from v1 of the ranker, 12/20/2026*

When I first tested the ranker, it was before the Hydrus integration. Therefore, I was using the `/hydrus-export/highly-rated` folder, which is an automatic Hydrus export of images and GIFs with ratings higher than 3 out of 5. I did 400 ratings on images in this set and was happy with the results, it seemed like the rankings were trending in an accurate direction the more ratings I did. But I also thought that this was a skewed sample, so once we had the full library I reset the rank history and started again, with some of the default exclusions based on namespaces (`meta:`, `source:`, `success:`, and `page:`), and `rating=1-5` (because 0 is actually an administrative rating in my current Hydrus schema.)

I first called what I was experiencing "recency bias", where I felt compelled to rate certain images differently because I'd seen them a lot of times. I kind of noticed it in the smaller /highly-rated set, but since that was a smaller set it wasn't as noticeable as when I quadrupled the sample size. Now that I see the code and have your explanation, I think what was happening is that I was sensing the "anchors", or at least sensing the images that were more likely to get selected as anchors. The images at `GET /media?sort=chances` are the ones I was referring to--the first fifteen or so on this sort are the ones I started feeling this on first. I felt compelled to either vote for the image I kept passing on, or to vote against the image that had won the last six times it showed up.

I looked a little more into it based on the facts you surmised from the initial analysis. I thought I would find a strong correlation between items with a ton of one-off obscure tags, and certain nodes (`/media/384`, `/media/151`, `/media/2391`) sort of bear this out. Others, though, surprise me a bit, like `/media/1122` or `/media/1183`. They don't have a lot of tags, but were still seen a lot.

Some of this I can see is an issue with different tag schemas leaking through. My own personal tag schema is much less verbose than other online sources. I have a filter on my Hydrus that only allows about 200 general tags through to cut down on the noise that happens when people start tagging every tiny thing they see in the image, rather than focusing on the important parts. However, I don't have exclusions on namespaces, so there's a ton of junk on `species:` coming in from other sources that I don't care about, and sometimes `series:` gets equally verbose. If the ranker is trying to pick images for anchors for those, it just means I need to expand my exclusion list.

I'm not sure if anything should be adjusted yet; but I did want to give a qualitative view back to the quantitative algorithm, since this is what Mimi is all about.
## Findings from the data (12/20/2026)

Checked against the live database: user 1, 570 comparisons since the reset, an images-only pool of about 2,400 items, and exclusions `meta:`, `page:`, `source:` and `success:`. Queries were read-only.

**The repeats are anchors, but tag count isn't what picks them.** An anchor is the most uncertain item in a sample of 200, where "uncertain" means the *mean* σ² of its eligible tags. Because it's a mean, the number of tags doesn't matter: across the pool, tag count has essentially no correlation with how often an item appears (−0.04). What matters is the *share* of rare tags (+0.34). In practice, an item becomes an anchor by having none of the popular tags.

- `/media/1122` has 4 eligible tags, none of them common (`summoning`, `title:summoning serial`, `series:corruption of champions`, `character:cait`). It is currently the #1 anchor in the pool and has the most comparisons of any item (14, record 7–7).
- `/media/1183` has 4 mid-frequency swimsuit tags plus `character:ganyu`, and none of the very common ones. It ranks #35.
- `/media/384` has many rare spider-verse tags, but `breasts` and `rating:explicit` (the two most-compared tags, σ ≈ 5.1–5.3) pull its mean down. It ranks #24.

**Uncertainty barely moves, so anchors keep coming back.** A tag starts at σ 8.33, and even the most-compared tag (`breasts`, 135 comparisons) is only at 5.13.

| Comparisons per tag | Average σ |
|---|---|
| 1 | 8.28 |
| 6–15 | 7.89 |
| 16–50 | 7.23 |
| 51–150 | 6.05 |

Being compared barely lowers an item's anchor score, so the ranking of anchors hardly changes. With a sample of 200 from about 2,400 items, anchors come from roughly the top 1–2% of the pool. The same few dozen items cycle through, held off only by the 20-matchup cooldown. That's the feeling of seeing the same image six times.

**Heavily tagged items learn even more slowly.** Each comparison's update is split across all the tags that differ between the two items. With about 14 comparisons each, the tags on `/media/1122` (4 tags) are down to σ 7.57, while those on `/media/384` (about 20 tags) are still around 7.93. That is how "lots of obscure tags" does matter: the item stays uncertain longer. `/media/1906` (8 League of Legends `character:` tags) has gone 0–13 and is still the #2 anchor. Wins and losses don't affect anchor choice; only uncertainty does.

**`sort=chances` isn't a clean measure of this round.** Chances live in UserMedia, and resetting the rank history didn't reset them, so they still include the 400 comparisons from `/highly-rated`. For example, `/media/151` has 16 chances but only 3 comparisons since the reset. Comparison counts per item are the accurate exposure measure.

**Where the rare tags actually are.** Among eligible tags in the pool:

| Namespace | Tags | Used on one item |
|---|---|---|
| `character:` | 547 | 297 |
| `creator:` | 327 | 204 |
| `series:` | 227 | 95 |
| `species:` | 26 | 21 |

There is also a typo namespace, `chacter:`, on `/media/946` (the #3 anchor).
