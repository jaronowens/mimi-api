*Drafted by Claude (2026-12-20) from [ranker-v1.md](../ideas/ranker-v1.md) and the conversation that followed it
(2026-12-20). The user's framing: "Do you like cake or pie better?" is a useful question, but "do you like cake or your
brother better?" isn't. Builds on [spec 24](../24-matchmaking-exposure/spec.md). Open questions are at the end.*

The ranking model ([spec 15](../15-tag-ranking/claude-spec.md)) treats every eligible tag as the same kind of thing. An
image is a team whose players are its tags, its strength is the sum of their affinities, and a comparison updates every
tag the two images don't share. So when an image tagged `character:cait` beats one tagged `cake`, the model splits the
credit between them as if both answered the same question. They don't:

- **They're different kinds of preference.** Content tags (`cake`, `swimsuit`, `vibe:glamorous`) describe what's
  in the picture. Identity tags (`character:cait`, `creator:owler`, `series:league of legends`) say who or what it
  is. Liking a character and liking a kind of scene are separate preferences, with no shared scale to compare them on.
- **Identity tags rarely carry over to other images.** In the live data, 297 of 547 `character:` tags and 204 of 327
  `creator:` tags are on a single image, compared with 44 of 292 general tags. An affinity for `character:cait`
  covers 2 images, while `breasts` covers 627. When rare identity tags take credit, content tags learn more slowly, and
  content tags are what predict how the user will feel about a new image.

Identity preference still matters, just less. This spec separates the two kinds of preference instead of dropping one.

## Core model

**Every eligible tag has a kind for each user: `content`, `identity` or `excluded`.** `excluded` is what rank
exclusions do today, so exclusions become one of three kinds.

**A tag's kind is decided by rules, mostly per namespace.** In order, the first match wins:

1. A user rule whose pattern is the tag's exact name.
2. The user rule with the **longest** matching namespace prefix (`series:nier:` beats `series:`). Prefixes match the
   way exclusion patterns do today: by string prefix, not by spec 20's generated namespace column.
3. **Mimi's default for the tag's namespace** (spec 20's `namespace` column), from a built-in table.
4. `content`.

**The defaults are opinionated on purpose.** Namespaces are a per-library convention, and each user's are somewhat
arbitrary. Mimi's evaluations need a line drawn somewhere, so it ships a default table built from common Hydrus and
booru conventions. Any user can override any namespace or single tag. A namespace not in the table, including typos
like `chacter:`, counts as `content` until someone gives it a rule. `GET /rank/tag-kinds` lists each namespace with
where its kind came from, so these are easy to spot.

**Default table** (question 1):

| Kind | Namespaces |
| --- | --- |
| `identity` | `character`, `creator`, `artist`, `series`, `copyright`, `person`, `studio`, `title` |
| `content` | no namespace (general tags), and every namespace not listed |
| `excluded` | none (question 2) |

**Each kind is its own model.** Every comparison is applied twice, each time with spec 15's update rule:

- to the **content** tags of both images (shared tags removed, skipped if either side has none left);
- to the **identity** tags of both images (the same).

Cake is only ever weighed against pie, and your brother against your sister. A tag belongs to exactly one kind, so
`TagAffinities` stays as it is, one row per user and tag, and the kind is implied. Each tag's `comparisons` count only
covers its own model's updates.

**Each model treats every comparison as if only its own tags mattered.** Each model is sound on its own, but adding
their scores counts the same evidence twice. That's the price of avoiding a joint model, which would bring back the
problem this spec removes. The identity weight below makes up for part of it.

**The rank score combines the two, with identity counting less.**

```
rankScore = contentScore + IDENTITY_WEIGHT × identityScore
```

Each part is today's rule applied to that kind's eligible tags: the mean affinity, where a tag with no affinity counts
as 0, and an image with no tags of that kind scores 0 for it. `rankScore` is `null` only when neither kind has a tag with
an affinity, as today. `IDENTITY_WEIGHT` is 0.25 (question 3).

**Matchmaking runs on the content model only.** Learning content preferences is the point of matchups. The identity
model learns from whatever pairs come up: in the existing history, 494 of 570 comparisons would have taught both
models, 63 only content, and 12 only identity. Specifically:

- **Pool:** an image needs at least 3 eligible **content** tags. That keeps 2,299 of today's 2,424 images.
- **Teachable:** the two images must differ in at least one **content** tag on each side.
- **Anchor and opponent scores** (spec 24): the σ² terms use informative **content** tags, and `p` comes from the
  content model.
- **`winProbability`** in the `GET /rank/matchup` response is the content model's (question 5).

## Data and schema

One migration:

- `RankExclusions` becomes `RankTagRules (userID, pattern, kind)`, with `kind` limited to `content`, `identity` or
  `excluded` and primary key `(userID, pattern)`. Existing rows move over with kind `excluded`. The 200-entry limit
  (`MAX_EXCLUSIONS`, renamed `MAX_TAG_RULES`) still applies.
- `TagAffinities`, `Comparisons` and `RankState` don't change.

The default table and `IDENTITY_WEIGHT` live in `service/rankModel.ts`, and `MODEL_VERSION` goes up by 1. The default
table changes how comparisons replay, so changing it later also needs a bump. `IDENTITY_WEIGHT` is read only when
scoring, so changing it doesn't.

The SQL exclusion rule (`excludedSQL` in `repository/rank.ts`, kept in step with `isExcluded`) becomes a kind rule.
Rank scores are computed in SQL, so the resolution order above has to exist in both places, as exclusions do today.
Resolving kinds in TypeScript once per request and passing a tag-to-kind table into SQL may be simpler. That's left to
the implementation plan.

## Routes

- **`GET /rank/tag-kinds`** replaces `GET /rank/exclusions` (question 4):

  ```json
  {
    "rules": [{ "pattern": "meta:", "kind": "excluded" }, { "pattern": "collection:", "kind": "content" }],
    "namespaces": [
      { "namespace": "character", "kind": "identity", "source": "default", "tags": 547 },
      { "namespace": "chacter", "kind": "content", "source": "fallback", "tags": 1 },
      { "namespace": "meta", "kind": "excluded", "source": "rule", "tags": 40 },
      { "namespace": null, "kind": "content", "source": "default", "tags": 292 }
    ]
  }
  ```

  The counts above are examples. `source` is `rule`, `default` or `fallback`. `namespaces` lists every namespace in the library (spec 20's
  namespace listing), with `null` for general tags.
- **`PUT /rank/tag-kinds`** takes `{ "rules": [{ pattern, kind }] }`, replaces the caller's rules, rebuilds, and
  answers `204`. Patterns are normalized as exclusion patterns are now. A duplicate pattern, an unknown kind or more
  than 200 rules answers `400`.
- **`GET /rank/tags`** adds `kind` to each item, and a `kind=content|identity` filter. Without the filter it lists both
  kinds together, as now.
- `GET /media` `sort=rank` and `include=rank`, and `GET /rank/agreement`, use the combined score. Their shapes don't
  change.

## Keeping data consistent

Today a tag rename doesn't mark anyone stale, because affinities are keyed by tag ID. With kinds, a rename can change
a tag's kind (`chacter:ahri` → `character:ahri` moves it from content to identity). So:

- **Tag renamed:** if its kind changes for any user under that user's rules, mark stale the users with a comparison
  involving it. Rules that name it follow the new name, as exclusion patterns do now.
- **Namespace renamed** (spec 20): rules with the old prefix are rewritten, as now. The defaults may also give the new
  namespace a different kind, so mark stale every user with a comparison involving a tag in that namespace.
- **Tag merged or deleted, media deleted or retagged:** unchanged. These already mark users stale.
- **Rules replaced** (`PUT /rank/tag-kinds`): rebuild, as `PUT /rank/exclusions` does now.

## Worked example

Live data, with the default table and the user's current exclusions (`meta:`, `page:`, `source:`, `success:`) carried
over as `excluded` rules.

**`/media/1906` against `/media/384`, `/media/384` wins.**

| | `/media/1906` | `/media/384` |
| --- | --- | --- |
| Content tags | `collection:general`, `vibe:glamorous`, `playboy bunny` | `breasts`, `rating:explicit`, `masturbation`, `leotard`, `abs`, `bodysuit`, … (12) |
| Identity tags | `series:league of legends`, 8 `character:` tags (`ahri`, `miss fortune`, …) | `series:marvel`, `series:spider-verse`, …, `character:gwen stacy`, `character:spider-gwen`, `creator:nudiedoodles` |

1. **Content model:** 3 tags against 12, no tags shared. The content tags on `/media/384` gain and the content tags on
   `/media/1906` lose. This is the "pie over cake" answer.
2. **Identity model:** 9 tags against 8, no tags shared. The Spider-Verse tags gain over the League of Legends ones.
   This is the "sister over brother" answer, learned separately.
3. **Today**, all 32 tags go into one update. The 8 League characters, most of them on 2–4 images, take most of the loss and dilute what
   the content tags learn. `/media/1906` has lost 13 times and is still the #2 anchor, because its rare characters stay
   uncertain.
4. **With this spec**, `/media/1906`'s anchor uncertainty comes from its 3 content tags only. Its characters still get
   learned, but they no longer decide which matchups get made.

**`/media/1122` leaves the pool.** Its eligible tags are `summoning` (content), `title:summoning serial`,
`series:corruption of champions` and `character:cait` (all identity). One content tag is below the minimum of 3, so it
isn't offered in matchups. Its existing comparisons still replay, and its identity tags keep what they learned.

**The rank score of `/media/1906`** is the mean affinity of its 3 content tags plus 0.25 times the mean affinity of its 9
identity tags. A strong dislike of League characters lowers the score by a quarter of the effect it has today.

## Testing

- Kind resolution: an exact-name rule beats a prefix rule, a longer prefix beats a shorter one, a rule beats the
  default, the default beats the fallback, and an unknown namespace is `content`.
- A comparison updates content and identity tags in separate calls. Content tags are never in the same update as
  identity tags.
- A comparison where one side has no identity tags leaves every identity tag unchanged, and likewise for content.
- The rank score equals the content mean plus `IDENTITY_WEIGHT` times the identity mean, with `null` only when neither
  kind has an affinity.
- The pool needs 3 content tags. A pair that differs only in identity tags isn't teachable.
- The migration moves exclusion rows to `RankTagRules` with kind `excluded`, and a rebuild gives the same affinities
  for excluded tags as before.
- A rename that changes a tag's kind marks the right users stale. One that doesn't, doesn't.
- `GET /rank/tag-kinds` reports `rule`, `default` and `fallback` sources correctly.

## Out of scope

- **Dedicated identity matchups** (pairs picked to teach the identity model). See question 6.
- **Separate rank scores for each kind** in `GET /media` or `/rank/agreement`. See question 7.
- **A joint model** that learns both kinds together while keeping them on separate scales. That's the statistically
  cleaner design, but much more complex, and not needed while the identity weight is a judgment call anyway.
- **Resetting `chances`, `views` and `picks`**, as in spec 24.

## Acceptance

- Every eligible tag resolves to exactly one kind by the four-step order, and the default table is in
  `service/rankModel.ts`.
- Each comparison updates the content model and the identity model separately, and `MODEL_VERSION` is bumped, so every
  user rebuilds once.
- `rankScore = contentScore + 0.25 × identityScore` everywhere a rank score appears.
- Matchmaking uses only the content model: the pool needs 3 content tags, teachability is judged on content tags, and
  the scores and `winProbability` come from the content model.
- `/rank/exclusions` is replaced by `/rank/tag-kinds`, and existing exclusions carry over as `excluded` rules.
- `GET /rank/tags` reports each tag's kind and can filter by it.

## Open questions

1. **Is the default table right?** In particular:
   - `title:` as identity: it names a specific work.
   - `collection:` left as content. It's your own namespace, and `collection:general` has 122 comparisons with
     affinity −6.08, so it clearly says something, but it's your call what.
   - `species:` left as content. It's content in principle, but yours is mostly noise from other taggers.
   - `rating:` and `type:` as content.

   Recommendation: as written, with `collection:` and `species:` set by your own rules rather than by the defaults.
2. **Should the defaults exclude anything?** Spec 15 decision 4 says new users start with no exclusions. Hydrus and
   booru `meta:`, `source:` and `page:` tags never describe preference. Recommendation: default `meta`, `source` and
   `page` to `excluded`. Opinionated defaults are the point of this spec, and your own `success:` stays a rule.
3. **Should `IDENTITY_WEIGHT` be a per-user setting or a constant?** Recommendation: a constant (0.25) for now. It
   only affects scoring, so it can become a setting later without a rebuild.
4. **Should `/rank/exclusions` be replaced or kept as an alias?** Recommendation: replace it. The comparison app is the
   only client and is still in development.
5. **Should `winProbability` in the matchup response come from the content model or the combined score?**
   Recommendation: the content model, since that's what chose the pair. A combined probability would be computed from
   two models that each counted the same evidence.
6. **Should there be identity matchups**, for example a share of pairs chosen to teach the identity model?
   Recommendation: not now. The identity model already learns from about 89% of comparisons.
7. **Should the two scores be exposed separately** (for example `include=rank` returning `{ score, content, identity
   }`)? Recommendation: not in this spec. It's useful for tuning the weight, so it could be a small follow-up.
