# Summary: Hydrus availability

Implemented 2026-12-19 from [spec.md](spec.md) and [implementation.md](implementation.md), in one pass by Claude Opus
5.5 with no subagents (so no progress.md, at your request).

## What changed

- **`service/hydrusAvailability.ts` (new).** The online flag: starts offline, `markOnline` / `markOffline` (logging
  and calling `onChange` only on a flip), a heartbeat (`start` / `stop`, `verify_access_key` every 30 s with a 5 s
  timeout, one probe at a time, an `unref()`'d timer), and `wrapFactory`, a `Proxy` over every client method that
  reports each call's outcome. It also holds the registry (`registerHydrusAvailability` / `hydrusAvailabilityFor`)
  that lets services find the flag through their database connection. `STATUS_TIMEOUT_MS` moved here from
  `hydrusService.ts`, so `GET /hydrus` and the heartbeat share it.
- **`service/fileSource.ts`.** `isHydrusActive` split into `hasHydrusConnection` (connected rule) and `isHydrusOnline`
  (connected and online). Media search, `hash=`'s 404, media detail, tag suggestions, the rank pool, matchup and
  `GET /hydrus/files` nodes, and the thumbnail job use the online rule. Collections (list previews and detail nodes,
  through `getMediaNodesByIds(..., { rule: 'connected' })`) keep the connected rule.
- **Wiring.** `createApp` takes `hydrusAvailability` (default: one that's never started), wraps
  `hydrusClientFactory` with it and registers it against `db`. `bin/www.ts` starts the heartbeat once the database is
  ready, wraps the thumbnail job's factory, and triggers the thumbnail job when Hydrus comes back. `DELETE /hydrus`
  marks it offline.
- **`GET /status`** gains `hydrus: { online, checkedAt } | null` (`HydrusAvailabilityStatus` in `@mimi/api-types`).
  It answers `null` while the database is starting or if the Settings read fails, so `/status` itself never fails.
- **Tests.** `createTestApp` takes `hydrusOnline` (default `true`), so existing tests see loaned media as before. New
  files: `test/unit/hydrusAvailability.test.ts` (12 tests) and `test/integration/hydrusAvailability.test.ts` (9
  tests), covering everything listed under Testing in the spec. Four existing tests that compared the whole `/status`
  body now expect `hydrus: null`. Suite: 1,336 passing.
- **README.** A new "When Hydrus is offline" section under Loaned media (including `GET /status`'s new field, which
  the README didn't document before), and the "Where an item's file comes from" paragraph now says "while Hydrus is
  online".

## Live check

Against a copy of the live database (`VACUUM INTO`) and the running Hydrus, on port 3077 with its own thumbnail
folder:

- Hydrus was online about a second after the database was ready (`Hydrus is back online` in the log). `GET /media`
  had a `total` of 2,825, 2,155 of them loaned.
- With the copy's saved URL pointed at a closed port, the heartbeat marked it offline **14 s** later. `GET /media`
  dropped to the 670 local items, `fileSource=hydrus` found nothing, `GET /media/129` (loaned) answered `200` with its
  tags and null file fields, and tag suggestion counts dropped to match.
- With the URL restored, it was back online **25 s** later, with all 2,825 items. Both delays are within the 30 s
  interval, as expected.

## Bugs and notes

- No bugs in existing code turned up. The first test run's failures were the four `/status` body checks (expected:
  a new field) and three mistakes in the new tests (a probe still running when `stop()` is called finishes afterwards;
  `PUT /rank/exclusions` answers 204; user data is set with `PATCH /user/media`).
- `GET /status` didn't catch errors from the new Settings read. It now falls back to `hydrus: null`, so a broken
  database can't make `/status` answer 500.
- A thumbnail pass that is already running keeps the client it started with, so a pass that began while Hydrus was
  online keeps trying downloads after it goes down. Each failure is caught as before and reported to the flag. The
  next pass skips loaned images.
- The Client API was off when the live check began. You turned it back on after seeing the failed probe, before the
  test server started, so the server saw it online from its first heartbeat.
- The `markHydrusOnline` test helper the plan suggested wasn't needed: no unit test calls a service with a saved
  connection and expects loaned media. It was left out.
