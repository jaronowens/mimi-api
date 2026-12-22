
I like the direction this is going to try and solve the problem. Tracking identity and content in two models will most likely make the model better at prediction long-term. I answered open questions 1 and 2 below, and I agree with your recommendations for all the other open questions.
## Questions 1 & 2
### Default Table (open question 1)

| Kind       | Namespaces                                                |
| ---------- | --------------------------------------------------------- |
| `identity` | `character`, `person`, `creator`, `series`                |
| `content`  | no namespace (general tags), and any namespace not listed |
| `excluded` | `meta`, `page`                                            |
### Default exclusions (open question 2)
I agree that `meta` and `page` should be default exclusions. They aren't going to teach us anything long-term.
`source` and `collection` are personal namespaces. `source` indicates whether the file was downloaded through Hydrus, or something I previously had in my collection. The `collection` namespace is basically marking something that isn't a part of `success`. They divide my collection into parts, and they should be in the `meta` namespace, really, but I made them before I understood that was a thing I could do.
`collection:general` being at -6.08 is a good indicator that the model is working (since `success` should be my favorite images in the collection), but it's not something the Mimi model needs to account for. They'll be personal user exclusions eventually, and until then they're good examples of the value of content namespaces and proof that the "opinionated, but changeable" structure we're building works.
## Identity Tags

When I read the spec originally, I balked at the idea of mixing identity into a single pool, but after thinking it through and refining the list, I think it's the right thing to do. The following sub-sections are some thoughts I had while coming to this conclusion, brought forward in case they point towards any truth I'm not seeing:
### `character:` and `person:` having a higher weight?
I hesitate to suggest this before I get a feel for the changes we're making, but I do think that characters are important. I also think a user is more likely to resonate with a character or setting they are familiar with. However, I think that it may be best to wait and see how the new changes bear out before bringing weights into it.
### Creator namespace
There is an important thing about finding a creator who's content you enjoy, and one of the goals of Mimi is to pull creators of highly-rated images forward and encourage the user to find more of their work. However, from personal experience, this is *not automatic:* sometimes it works, and sometimes it really doesn't.
For example, some of my lowest rated affinities are creator tags: `creator:nat the lich` and `creator:sasha khmel`. In the timeframe in between me finding Hydrus and me reviving the Mimi project, I tried using Hydrus's subscription feature to automatically download media from certain creators, and these two artists were *hand-selected* because of how much I appreciated their art. This has backfired spectacularly--my collection was flooded with images I appreciated fine, but generally lose to my hand-picked collection. The ratings bear that out and send an unfortunate signal that I actually do not wish to see their content.
I'm not sure if this means anything for the model. I think what realistically needs to happen is I need to remove those filler images from my collection, and maybe this problem will fix itself. But I wanted to bring it forward as a data point in case it does affect our decision making here. I also think that whatever Mimi does in the future to try and promote creators, will be an opt-in manual thing, instead of a special exception in the model.
## Other notes on the spec

In response to point 2 on line 28 of the tag-kinds spec: "Longest matching prefix wins" makes `series:nier:` behave like a sub-namespace that can override `series:`. **Limit rules to an exact tag name or a whole namespace** (`series:`, matched on the namespace column), and drop longest-prefix. The four-step order becomes exact tag rule → namespace rule → default → `content`. To give a specific title a different kind, use an exact-tag rule.