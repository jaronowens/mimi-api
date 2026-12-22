*Drafted by Claude (2026-12-20) from [ranker-v1.md](../ideas/ranker-v1.md) and the conversation that followed it
(2026-12-20). The user's framing: "Do you like cake or pie better?" is a useful question, but "do you like cake or your
brother better?" isn't. Builds on [spec 24](../24-matchmaking-exposure/spec.md). Revised 2026-12-21 from the user's
answers in [tag-kinds-response.md](../ideas/tag-kinds-response.md) and the conversation that followed. Every question
is answered. Decisions are at the end.*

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

**A tag's kind is decided by rules, mostly per namespace.** A rule's pattern is either an exact tag name or a whole
namespace (`series:`, one colon, at the end). In order, the first match wins:

1. A user rule whose pattern is the tag's exact name.
2. A user rule for the tag's namespace, matched on spec 20's generated `namespace` column (the text before the first
   colon). `series:nier:automata` is in namespace `series`, and a colon in a subtag means nothing.
3. **Mimi's default for the tag's namespace**, from a built-in table.
4. `content`.

This replaces today's string-prefix matching for exclusions, where `series:nier:` acted like a sub-namespace. To give a
single title a different kind, use an exact-tag rule.

**The defaults are opinionated on purpose.** Namespaces are a per-library convention, and each user's are somewhat
arbitrary. Mimi's evaluations need a line drawn somewhere, so it ships a default table built from common Hydrus and
booru conventions. Any user can override any namespace or single tag. A namespace not in the table, including typos
like `chacter:`, counts as `content` until someone gives it a rule. `GET /rank/tag-kinds` lists each namespace with
where its kind came from, so these are easy to spot.

**Default table** (questions 1, 2, 8 and 9):

| Kind | Namespaces |
| --- | --- |
| `identity` | `character`, `person`, `creator`, `artist`, `series`, `copyright` |
| `content` | no namespace (general tags), and every namespace not listed |
| `excluded` | `meta`, `page` |

`excluded` defaults replace spec 15 decision 4 (new users start with no exclusions): `meta:` and `page:` tags never
describe a preference. Personal namespaces such as `source:`, `success:` and `collection:` are each user's own rules.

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
  `excluded` and primary key `(userID, pattern)`. Existing rows move over with kind `excluded`. A stored pattern that
  ends in `:` and has more than one colon (`series:nier:`) can't be expressed under the new rules, so the migration
  drops it and logs it (the live data has none). The 200-entry limit (`MAX_EXCLUSIONS`, renamed `MAX_TAG_RULES`) still
  applies.
- `TagAffinities`, `Comparisons` and `RankState` don't change.

The default table and `IDENTITY_WEIGHT` live in `service/rankModel.ts`, and `MODEL_VERSION` goes up by 1. The default
table changes how comparisons replay, so changing it later also needs a bump. `IDENTITY_WEIGHT` is read only when
scoring, so changing it doesn't.

The SQL exclusion rule (`excludedSQL` in `repository/rank.ts`, kept in step with `isExcluded`) becomes a kind rule.
Rank scores are computed in SQL, so the resolution order above has to exist in both places, as exclusions do today.
Without longest-prefix matching it's two lookups (exact name, then `Tags.namespace || ':'`), both indexed. Resolving
kinds in TypeScript once per request and passing a tag-to-kind table into SQL may still be simpler. That's left to the
implementation plan.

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

  The counts above are examples. `source` is `rule`, `default` or `fallback`. `namespaces` lists every namespace that
  has at least one tag on a media item, with `null` for general tags, and `tags` counts only those tags. A namespace
  whose tags are all on no media (left behind after a retag in Hydrus) isn't listed, so cleaned-up typos don't linger
  as `fallback` rows. This differs from spec 20's `GET /namespaces`, which lists every namespace in `Tags`.
- **`PUT /rank/tag-kinds`** takes `{ "rules": [{ pattern, kind }] }`, replaces the caller's rules, rebuilds, and
  answers `204`. Patterns are normalized as exclusion patterns are now. A duplicate pattern, an unknown kind, a
  pattern ending in `:` with more than one colon, or more than 200 rules answers `400`.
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
over as `excluded` rules. The `meta:` and `page:` rules now repeat the defaults, which is harmless.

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
   the content tags learn. `/media/1906` has lost 13 times and is still the #2 anchor. Spec 24 already ignores its
   characters on fewer than 3 images when measuring uncertainty, but the ones on 3 or more, and
   `series:league of legends`, still count and stay uncertain.
4. **With this spec**, `/media/1906`'s anchor uncertainty comes from its 3 content tags only. Its characters still get
   learned, but they no longer decide which matchups get made, however common they are.

**`/media/1122` leaves the pool.** Its eligible tags are `summoning` and `title:summoning serial` (content, since
`title` isn't in the default table), and `series:corruption of champions` and `character:cait` (identity). Two content
tags is below the minimum of 3, so it isn't offered in matchups. Its existing comparisons still replay, and its
identity tags keep what they learned.

**The rank score of `/media/1906`** is the mean affinity of its 3 content tags plus 0.25 times the mean affinity of its 9
identity tags. A strong dislike of League characters lowers the score by a quarter of the effect it has today.

## Testing

- Kind resolution: an exact-name rule beats a namespace rule, a rule beats the default, the default beats the
  fallback, and an unknown namespace is `content`. A namespace rule `series:` covers `series:nier:automata`.
- With no rules, `meta:` and `page:` tags are excluded.
- `PUT /rank/tag-kinds` rejects `series:nier:` and accepts the exact tag `series:nier:automata`.
- A comparison updates content and identity tags in separate calls. Content tags are never in the same update as
  identity tags.
- A comparison where one side has no identity tags leaves every identity tag unchanged, and likewise for content.
- The rank score equals the content mean plus `IDENTITY_WEIGHT` times the identity mean, with `null` only when neither
  kind has an affinity.
- The pool needs 3 content tags. A pair that differs only in identity tags isn't teachable.
- The migration moves exclusion rows to `RankTagRules` with kind `excluded`, and a rebuild gives the same affinities
  for excluded tags as before.
- A rename that changes a tag's kind marks the right users stale. One that doesn't, doesn't.
- `GET /rank/tag-kinds` reports `rule`, `default` and `fallback` sources correctly, and leaves out a namespace whose
  only tags are on no media.

## Out of scope

- **Dedicated identity matchups** (pairs picked to teach the identity model). See question 6.
- **Separate rank scores for each kind** in `GET /media` or `/rank/agreement`. See question 7.
- **A joint model** that learns both kinds together while keeping them on separate scales. That's the statistically
  cleaner design, but much more complex, and not needed while the identity weight is a judgment call anyway.
- **Resetting `chances`, `views` and `picks`**, as in spec 24.
- **Weights within a kind**, such as `character:` and `person:` counting for more than `series:`, or one content
  namespace counting for more than another. Worth revisiting once the two-model split has run for a while.
- **Promoting creators** of highly ranked images. A future, opt-in feature, not an exception in the model. Creator
  affinities can mislead: a creator whose work came in bulk through a Hydrus subscription can rank low even when the
  user likes them, because their images are compared against a hand-picked collection.

## Acceptance

- Every eligible tag resolves to exactly one kind by the four-step order, rules match an exact tag or a whole
  namespace only, and the default table is in `service/rankModel.ts`.
- Each comparison updates the content model and the identity model separately, and `MODEL_VERSION` is bumped, so every
  user rebuilds once.
- `rankScore = contentScore + 0.25 × identityScore` everywhere a rank score appears.
- Matchmaking uses only the content model: the pool needs 3 content tags, teachability is judged on content tags, and
  the scores and `winProbability` come from the content model.
- `/rank/exclusions` is replaced by `/rank/tag-kinds`, and existing exclusions carry over as `excluded` rules.
- `GET /rank/tags` reports each tag's kind and can filter by it.

## Questions and answers

1. ~~**Is the default table right?**~~ **Answered:** identity is `character`, `person`, `creator` and `series`, plus
   the synonyms from question 8. Everything else, including `rating:`, `type:`, `species:` and `collection:`, is
   content. `collection:` and `source:` are personal and will become the user's own exclusions later.
2. ~~**Should the defaults exclude anything?**~~ **Answered:** `meta` and `page` are excluded by default. `source` is
   personal, so it stays a user rule.
3. ~~**Should `IDENTITY_WEIGHT` be a per-user setting or a constant?**~~ **Answered:** a constant (0.25) for now.
4. ~~**Should `/rank/exclusions` be replaced or kept as an alias?**~~ **Answered:** replace it.
5. ~~**Should `winProbability` come from the content model or the combined score?**~~ **Answered:** the content model.
6. ~~**Should there be identity matchups?**~~ **Answered:** not now.
7. ~~**Should the two scores be exposed separately?**~~ **Answered:** not in this spec. It could be a small follow-up,
   useful for tuning the weight.
8. ~~**Should `artist:` and `title:` be identity?**~~ **Answered (in part):** `artist` and `copyright` are identity.
   They're the common booru names for `creator` and `series`, and they cost nothing in a library that rarely uses them.
9. ~~**Should `title:` be identity?**~~ **Answered:** no. It isn't in the default table, so it's content by default.
   This user's `title:` tags were hand-made, and they'll exclude the namespace with their own rule.
