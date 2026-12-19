# Implementation plan: Hydrus availability

Plan for [spec.md](spec.md). Drafted 2026-12-19.

## Approach

Two decisions shape the plan. Both are open to change if you see a better route.

**1. The flag is found through the database connection, not threaded through every service.** Today's callers ask
`isHydrusActive(db)`, and most have only `db` (`searchMediaNodes`, `suggestTags`, `matchupPool`, `hasFile`,
`getMediaDetail`). Rather than add an `availability` argument to all of them and their routes, the app registers its
availability object against its resolved database connection in a module-level `WeakMap`
(`registerHydrusAvailability(db, a)` / `hydrusAvailabilityFor(db)`). `isHydrusOnline(db)` is then "a connection is
saved, and this db's availability says online". Every test app has its own in-memory db, so its flag can't leak
into other tests. A db with nothing registered counts as offline.

*Alternative:* pass the availability explicitly from `req.app.locals`, like `hydrusClientFactory`. That's more
explicit but touches about 8 signatures and their routes. Worth it only if you'd rather avoid the registry.

**2. Real traffic is reported by wrapping the client factory.** `availability.wrapFactory(factory)` returns a factory
whose clients report each call: `HydrusUnreachableError` or `HydrusAuthError` → `markOffline(message)`, any other
outcome (success, or a `HydrusRequestError`, meaning Hydrus answered) → `markOnline()`. `app.locals.hydrusClientFactory`
and the thumbnail job's factory are both wrapped, so file streams, thumbnail downloads, sync, buy/domains/trash,
`GET /hydrus` and `PUT /hydrus` all feed the flag without edits in each service.

*Known wrinkle:* a `PUT /hydrus` with a wrong key or URL fails verification, which marks the flag offline even though
the old, working connection is still saved. The next heartbeat (≤ 30 s) corrects it. Accepted as harmless; noted in
the README.

## Tasks

### 1. Availability module: `service/hydrusAvailability.ts`

- `createHydrusAvailability({ intervalMs = 30_000, timeoutMs = STATUS_TIMEOUT_MS, onChange? })` returning:
  - `isOnline(): boolean`, `checkedAt(): Date | null`, `lastError(): string | null`
  - `markOnline()`, `markOffline(reason)`: update `checkedAt`; call `onChange(online)` and log only on a flip
  - `wrapFactory(factory)`: as above. Wrap every client method generically (a `Proxy` or a loop over the method
    names), so new client methods are covered. `getFile` resolving to a `Response` counts as online.
  - `probe(db, factory)`: reads the saved connection. With none, `markOffline('no connection')` without a network
    call. Otherwise `verifyAccessKey({ timeoutMs })` and mark from the result. Only one probe in flight at a time.
  - `start(db, factory)`: probe now, then every `intervalMs` on an `unref()`'d timer. `stop()` clears it.
- Starts offline, with `checkedAt` null.
- Move `STATUS_TIMEOUT_MS` out of `hydrusService.ts` into this module, or into a shared constant, so both use one value.
- Registry: `registerHydrusAvailability(db, a)`, `hydrusAvailabilityFor(db)`, in the same module.
- Unit tests (`test/unit/hydrusAvailability.test.ts`), with a FakeHydrus and fake timers (`sinon` if it's already a
  dev dependency, otherwise short real intervals): starts offline; probe success / unreachable / unauthorized; no
  connection means no network call; wrapper marks offline on unreachable and auth errors and online on success and on
  `HydrusRequestError`; `onChange` fires once per flip; overlapping probes collapse; `stop()` stops.

### 2. Two predicates in `service/fileSource.ts`

- Rename `isHydrusActive` to `hasHydrusConnection(db)` (unchanged meaning).
- Add `isHydrusOnline(db)`: `hydrusAvailabilityFor(db)?.isOnline() === true && await hasHydrusConnection(db)`.
  Check the flag first, so an offline Hydrus costs no Settings read.
- Callers:
  - **Online rule:** `mediaService.searchMediaNodes` (line 93) and `hasFile` (`hash=` 404); `getMediaDetail` (line 170);
    `rankService.matchupPool` (line 292); `tagService` suggestions (line 77).
  - **Connected rule:** `collectionService` previews (line 257), and the collection detail's nodes.
  - `getMediaNodesByIds` (line 135) serves both: collection detail (connected) and `getNodesWithIncludes` (rank
    matchup nodes and `GET /hydrus/files` results: online). Give it an option such as `{ rule: 'online' |
    'connected' }`, default `'online'`, and pass `'connected'` from `collectionService`.
- Update the comments that state the file-source rule (`fileSource.ts` header, `HAS_FILE_SQL`, `mediaQueryParts`,
  `MediaQueryOptions.hydrusActive`) to say "online". The repository code itself doesn't change: it already binds
  the flag.

### 3. Wiring: `app.ts`, `bin/www.ts`, thumbnail job

- `createApp` takes an optional `hydrusAvailability`. Default: a new one that is never started, so the app still has no
  side effects. It stores it in `app.locals.hydrusAvailability`, wraps `hydrusClientFactory` with it, and calls
  `registerHydrusAvailability` once `db` resolves.
- `bin/www.ts`: creates the availability with `onChange: online => online && thumbnailJob.trigger()`, wraps the
  thumbnail job's factory with it, passes it to `createApp`, and calls `start(db, factory)` after `ready` resolves
  (offline until then, as the spec says).
- `thumbnailJob.runPass` (line 62): include loaned rows only when `isHydrusOnline(connection)`, not whenever a
  connection is saved.
- `hydrusService` `DELETE /hydrus`: `markOffline('connection removed')` after deleting. (PUT is covered by the
  wrapper: its `verifyAccessKey` success marks the flag online.)

### 4. `GET /status`

- `api-types/status.ts`: `hydrus: { online: boolean, checkedAt: string | null } | null`.
- `routes/status.ts`: `null` without a saved connection, otherwise the flag and `checkedAt` (ISO). `/status` is
  outside `requireDatabase`, so while the database is starting it answers `hydrus: null` rather than waiting.
- Export the type from `@mimi/api-types` like the others.

### 5. Test helper and existing tests

- `createTestApp` gains `hydrusOnline = true`: it builds the availability and marks it online without starting it,
  so existing tests that expect loaned media in `GET /media` keep passing unchanged. Tests flip it through
  `app.locals.hydrusAvailability`.
- Watch for tests that reach the default unreachable FakeHydrus and then expect loaned media: the wrapper now marks
  them offline. Fix each by giving it a reachable fake or re-marking online, case by case.
- Unit tests that call services directly with a saved connection (17 test files mention loaned media) need a
  registered availability. Add a `markHydrusOnline(db)` helper to `test/helpers` and use it where they fail.

### 6. Integration tests: `test/integration/hydrusAvailability.test.ts`

As listed under Testing in the spec: `GET /media` items and `total` both ways; `fileSource=hydrus` empty offline;
`hash=` 404 offline; tag suggestion counts equal `total` both ways; `GET /media/:id` 200 with null file fields and
intact tags/user data offline; rank pool excludes loaned offline, affinities identical across a flip; collections keep
file fields offline; `GET /status` with and without a connection; a `GET /hydrus/files/:hash` against an unreachable
fake marks offline, against a reachable one marks online; `DELETE /hydrus` marks offline; the thumbnail job skips
loaned images offline.

### 7. README

- "Where an item's file comes from": loaned items show while Hydrus is **online**, and what "online" means.
- `/hydrus` section: the heartbeat, what flips the flag, the `PUT` wrinkle, what's hidden and what isn't (the spec's
  table, condensed).
- `/status` section and its example: the `hydrus` field.

### 8. Live check

Against a copy of the live database and the local Hydrus (`local-hydrus.env`): start the server and confirm loaned
items appear within a few seconds of boot. Then point a copy's connection at a closed port (or ask you to close the
Hydrus client briefly), confirm they vanish within 30 s or at the first failed file fetch, and come back after. Note
the timings in summary.md.

## Order and sizing

Tasks 1 → 2 → 3 depend on each other. 4 needs 1. 5 and 6 follow 3. 7 and 8 come last. The whole thing is small enough
for one pass by one model, with no subagents. Progress goes in progress.md and the wrap-up in summary.md, as usual.

## Risks

- **Existing tests:** the change in meaning is what the tests are written against, so expect a round of fixes in
  task 5. The `hydrusOnline = true` default keeps most of them unaffected.
- **The registry hides a dependency.** A service reading the flag through `db` is less obvious than a parameter. The
  `isHydrusOnline` doc comment says where it comes from, and an unregistered db counts as offline, which is the safe
  side.
