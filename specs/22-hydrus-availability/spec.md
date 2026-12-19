*Drafted by Claude (2026-12-19) from a question about what happens to loaned media when the Hydrus Client API is
offline. No idea doc: the design choices were made in conversation (2026-12-19). All questions answered, see the end.*

Loaned media (specs/18-hydrus-loaned-media, specs/19-hydrus-mirror) are Media rows with no local file, whose file
comes from Hydrus. Whether they count as having a file is decided by `isHydrusActive` (`service/fileSource.ts`), which
only checks that a Hydrus connection is **saved**. It never asks whether Hydrus is **answering**. So when the Hydrus
client is closed, `GET /media` keeps listing loaned items with `imageURL`s that answer `502`, and the `total`, tag
suggestion counts and the rank pool all include files nobody can open.

This spec makes Mimi track whether Hydrus is reachable, and hides loaned media while it isn't.

## Core model

**Two separate facts.** *Connected* means a connection is saved (today's `isHydrusActive`). *Online* means it's
connected **and** Hydrus answered the last time Mimi checked. The file-source rule for listings becomes "mounted, or
loaned and in Hydrus while Hydrus is **online**".

**A background heartbeat keeps the online flag.** It runs while a connection is saved: it calls
`verify_access_key` every `HEARTBEAT_INTERVAL_MS` (30 s), with the same short timeout `GET /hydrus` uses
(`STATUS_TIMEOUT_MS`, 5 s). Requests only read an in-memory flag, so they never wait on Hydrus. A key Hydrus
refuses counts as offline too, since files can't be fetched with it.

**Real traffic updates the flag too.** Any Hydrus call Mimi makes (file streams, thumbnail downloads, sync, searches,
the `GET /hydrus` status probe) that fails as unreachable or unauthorized marks Hydrus offline right away. Any that
succeeds marks it online. So an outage shows up at the first failed fetch, not up to 30 s later. Errors from a request
Hydrus answered (a `4xx` for a missing file, say) say nothing about availability and leave the flag alone.

**Offline until proven.** At startup the flag is offline, and the first probe runs as soon as the database is
ready. `PUT /hydrus` verifies the key against Hydrus already, so a successful one marks it online. `DELETE /hydrus`
stops the heartbeat and sets the flag offline.

**Data doesn't change.** Nothing is written when the flag flips. `HydrusFiles.inHydrus`, tags, user data and
affinities stay as they are. Hiding is a read-time filter, so everything comes back the moment Hydrus does.

## What follows the online flag, and what doesn't

| Place | Rule while Hydrus is offline |
| --- | --- |
| `GET /media` items and `total` | Loaned items are left out. `fileSource=hydrus` finds nothing. `hash=` of a loaned item gives `404`. |
| `GET /tags?search=` counts | Loaned items aren't counted, so `count` still equals `GET /media`'s `total` for the tag. |
| `GET /media/:id` | A loaned item still answers `200`, with its tags and user data, but with `fileSource: null` and null file fields, as it does with no connection today. Never `404` (question 1). |
| Rank pool (`GET /rank/matchup`) and matchup nodes | Loaned items are left out of the pool. **Affinities and rank scores are unaffected:** they are rebuilt by replaying stored comparisons over the compared media's tags (`rebuildAffinities` in `service/rankService.ts`), not from the pool. Only which pairs are offered changes. |
| Collections (list, detail, covers, thumbnails) | **Unchanged: still follow the connected rule.** Loaned items keep their file fields and `previewURL`s, so cached thumbnails still show. Opening the full file `502`s until Hydrus is back (question 2). |
| `GET /media/unmounted` | Unchanged. It already leaves out rows Hydrus had at the last check, whatever the connection. |
| Thumbnail job | Skips loaned images while offline instead of failing each download. When the flag goes from offline to online it triggers a pass, so thumbnails missed during the outage get made. |
| `GET /hydrus/files/:hash` | Unchanged: it still tries Hydrus even if the flag says offline, since the flag can lag. Its result updates the flag. |
| `GET /hydrus`, sync, buy, domains, trash, `GET /hydrus/files` | Unchanged. They need Hydrus anyway and already answer `502` when it's down. Their results update the flag. |

## API changes

- **`GET /hydrus`** keeps its live probe and its `state`. Its result now also updates the flag.
- **`GET /status`** gains `hydrus: { online: boolean, checkedAt: string | null }`, or `hydrus: null` with no
  connection, so a front end can tell why loaned items vanished and show a banner (question 3). Readable without a
  live probe, so it stays cheap.
- No new routes and no schema change.

## Design sketch

- A small `hydrusAvailability` module (in `service/`) owns the flag: `isOnline()`, `markOnline()`,
  `markOffline(reason)`, `checkedAt`, a `start(db, factory)` / `stop()` heartbeat, and an `onChange` hook (used to
  trigger the thumbnail job). One instance per app, created in `bin/www.ts` beside the other jobs and passed to
  `createApp` like `thumbnailJob`. Tests build the app without starting it, so they control the flag directly.
- `service/fileSource.ts` gets two predicates: `hasHydrusConnection(db)` (today's `isHydrusActive`, used by
  collections) and `isHydrusOnline(db, availability)` (connected and online, used everywhere else). The existing
  `isHydrusActive` callers move to one or the other. Nothing in `repository/` changes: `HAS_FILE_SQL` already takes
  the flag as a bound parameter.
- The hooks into real traffic sit where Hydrus errors are already classified: `callHydrus` / `asHttpError` in
  `service/hydrusService.ts` and the `502` mapping in `service/hydrusFilesService.ts`, plus the thumbnail job's
  download and the file stream.
- Flips are logged once per change (`Hydrus is offline: <reason>` / `Hydrus is back online`), not on every probe.

## Edge cases

- **Paging across a flip.** A client paging `GET /media` while Hydrus goes down or comes back sees `total` change
  between pages and items shift, as it would after an import or a sync. No snapshotting.
- **Flapping.** A Hydrus that drops in and out makes loaned items appear and vanish. The flag isn't debounced; if
  that turns out noisy, a "two failures before offline" rule can come later.
- **A slow Hydrus.** A probe that times out (5 s) counts as offline, even if Hydrus would have answered at 6 s.
- **Changed connection.** `PUT /hydrus` to a different URL or key takes effect immediately: the next heartbeat probes
  the new settings.
- **Startup.** Loaned items are missing for the first second or two after boot, until the first probe succeeds.

## Testing

Unit tests for the availability module: starts offline; probe success/failure/unauthorized; real-traffic
`markOnline` / `markOffline`; a `4xx` from Hydrus leaves the flag alone; `onChange` fires once per flip; `stop()`
stops probing. Use a fake client and fake timers.

Integration tests, with a connection saved and the flag set by hand:

- `GET /media`: loaned items and `total` with the flag online vs offline; `fileSource=hydrus` empty offline; `hash=`
  of a loaned item `404`s offline.
- `GET /tags?search=` counts equal `GET /media`'s `total` both ways.
- `GET /media/:id` of a loaned item offline: `200`, null file fields, tags and user data intact.
- Rank: the pool leaves loaned items out offline; affinities are identical before and after a flip.
- Collections: a loaned item keeps its file fields and `previewURL` offline.
- `GET /status` reports `hydrus` with and without a connection.
- A failed `GET /hydrus/files/:hash` (unreachable) marks the flag offline; a successful one marks it online.

## Out of scope

- Telling *why* Hydrus is down beyond the error message (closed, wrong port, firewall).
- Debouncing or hysteresis on the flag.
- Making the interval or timeout configurable (constants for now; easy to move to `.env` later).
- Pushing flips to clients (websockets/SSE). Clients poll `GET /status`.

## Acceptance

- With a connection saved and Hydrus offline, `GET /media` and its `total`, `GET /tags?search=` counts, `GET
  /media/:id` file fields and the rank pool leave out loaned media; with Hydrus online they include them, as today.
- Collections behave as today in both states.
- The flag starts offline, follows the heartbeat and real Hydrus traffic, and no request waits on a probe.
- The thumbnail job skips loaned images while offline and runs a pass when Hydrus comes back.
- `GET /status` reports `hydrus.online` and `checkedAt`.
- The README's "Where an item's file comes from" paragraph, `/hydrus` section and `/status` section describe the
  new behaviour.

## Questions and answers (all answered 2026-12-19)

1. ~~**`GET /media/:id` for a loaned item while offline.**~~ **Answered (2026-12-19):** `200` with null file fields,
   never `404`. A `404` sends too broad a signal; with the signals split (the item exists, Hydrus is offline) the
   front end can react properly.
2. ~~**Collections.**~~ **Answered (2026-12-19):** keep their file fields (the connected rule), for the same reason:
   the front end can see that Hydrus is offline and change how it shows them.
3. ~~**`GET /status`.**~~ **Answered (2026-12-19):** add `hydrus: { online, checkedAt }`. Both answers above rely on
   the front end being able to tell that Hydrus is offline cheaply, and this is that signal.
4. ~~**Interval.**~~ **Default kept (2026-12-19):** 30 s between probes, 5 s timeout, as constants.
