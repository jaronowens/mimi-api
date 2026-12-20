# Implementation plan: `/api` route prefix

Plan for [spec.md](spec.md). Drafted 2026-12-20. All spec questions answered; none left open here.

## Approach

The work is small and serial: one change to `createApp`, two one-line changes to URL building, a mechanical rewrite
of the tests, and a small front-end change. It is done in one session without subagents (so no `progress.md`), API
first, then `mimi`. Commits are left to you. The natural split is one commit per repo, landed together, since each
side is broken without the other.

Two choices shape the plan:

**1. Test requests are rewritten literally, not through a prefixing helper.** A wrapper such as `api(app).get('/media')`
would make a smaller diff, but the tests would no longer show the real URLs. A scripted rewrite of string-literal
request paths, followed by a run that turns any miss into a `404`, keeps the tests readable and the change auditable.

**2. URL assertions use a new `TEST_BASE` (`${TEST_ORIGIN}/api`).** Tests that compare response URLs switch from
`TEST_ORIGIN` to `TEST_BASE`. `TEST_ORIGIN` stays for the few places that need the bare host.

## Tasks: mimi-api

### 1. Prefix and URL building

- `util/requestURL.ts`: export `API_PREFIX = '/api'`. `absoluteURL(path)` returns
  `` `${currentBase()}${API_PREFIX}${path}` `` (null stays null). Update the module comment: stored paths are relative to
  the API root, and the prefix is added here. `currentBase` stays the bare origin.
- `service/localFileService.ts`: `filePath` returns `` `/files/${encode(dir)}/${encode(file)}` ``, and its comment says
  so. No other change: startup sync's `urlChangedNodes` and `updateChangedLocalNodes` move the stored rows.
- `repository/schema.ts`: update the `imageURL` comment (line 27) to `/files/<directory>/<file>`.
- Grep for `currentBase(`, for `` `/${ `` in `service/` and `routes/`, and for response fields that hold a path, to
  confirm every URL goes through `absoluteURL`. Known sites: `fileSource.ts` (67, 82), `mediaService.ts` (181),
  `mediaDeletionService.ts` (109), `thumbnailSettings.ts` (36, 38), `routes/thumbnails.ts` (75).

### 2. One router in `createApp` (`app.ts`)

- Keep on `app`: `requestBase`, `cors`, the query parser, `morgan`, `express.json`, `express.urlencoded`,
  `cookieParser`, and the `app.locals` setup.
- Add `const api = express.Router()` and move onto it, in today's order:
  - the `/thumbnails` static mount and `thumbnailFallback`
  - the directory mounts, now `api.use(\`/files/${directory.name}\`, express.static(directory.path))`
  - every route mount from `/collection` to `/hydrus`, with `/user/media` and `/user/apps` still ahead of `/user`
- Then `app.use(API_PREFIX, api)`. The 404 handler and the error handler stay on `app`, after it.
- Update `createApp`'s doc comment: the routes listed as answering `503` are under `/api`, and so is the thumbnail
  cache.
- `service/startupService.ts`: remove `RESERVED_DIRECTORY_NAMES`; `isValidDirectoryName` becomes the regex test alone.
  Remove the comment above the thumbnail mount that relies on it. Check `test/unit/startupService.test.ts` for a test
  that `thumbnails` is rejected, and replace it with the integration test in task 4.

### 3. Remove the home page and pug

- Delete `routes/index.ts`, `views/` and `public/`, and the `indexRouter` import and mount.
- In `app.ts`, remove `app.set('views', ...)` and `app.set('view engine', 'pug')`, the `path` import if nothing else
  uses it, and the error handler's `req.path === '/'` pug branch. The handler always answers JSON.
- `scripts/copy-assets.js`: with `views` and `public` gone, the assets list is empty. Delete the script and drop
  `&& node scripts/copy-assets.js` from the `build` script.
- `npm uninstall pug`.
- README line 33: drop the sentence about `views/` and `public/` being copied at build time.

### 4. Tests

**Rewrite request paths.** A one-off Node script (kept in the scratchpad, not the repo) runs over `test/integration/*.ts`
and `test/helpers/index.ts` only. `test/helpers/fakeHydrus.ts` and `test/unit/` stay out, because their `.get('/...')`
calls are fake servers and plain Express apps, not Mimi requests. The script:

- rewrites `.get(`, `.post(`, `.put(`, `.patch(`, `.delete(` and `.head(` whose first argument is a string or template
  literal starting with `/`, prefixing `/api`
- rewrites the same for the local helper wrappers that take a path (`get(`, `put(`, `del(` in `collection.test.ts`,
  `doc(` in `apps.test.ts`, and any others found by grepping for `request(app).<method>(path`)

Then review the diff file by file. Known indirections to check by hand:

- `thumbnailPath()` in `hydrusFiles.test.ts`, used both as a request path and in URL assertions
- paths taken from response URLs (`new URL(x).pathname` in `hydrusDiscover.test.ts`), which already include `/api`
- `errors.test.ts`'s path list
- `test/helpers/index.ts`'s own requests (`/media`, `/user`, `/user/login`, `/collection`, `/hydrus/sync`)

**URL assertions.** Add `TEST_BASE = \`${TEST_ORIGIN}${API_PREFIX}\`` to the helpers and export it. Switch URL assertions
to it:

- `hydrusBuy`, `hydrusFiles`, `loanedMedia`, `media` and `mediaDeletion`
- any test asserting a local path, which becomes `/files/<directory>/...`
- the stored-path assertions in `test/unit/startupService.test.ts` (`'/fixtures/upper-case.JPG'` becomes
  `'/files/fixtures/upper-case.JPG'`)

**Unit tests.** `test/unit/requestURL.test.ts`: `absoluteURL('/pics/a.png')` gives `http://localhost:3000/api/pics/a.png`,
inside a request and with the fallback base. Also check `thumbnailSettings.test.ts`.

**New and changed integration tests:**

- `errors.test.ts`:
  - The 404 list covers old root paths (`/media`, `/status`, `/thumbnails/aa/x.webp`, `/fixtures/cat.jpg`), `/`,
    `/nope` and an unknown `/api/nope`. All answer the JSON 404.
  - Replace "keeps the pug error page for the home page" with "`/` answers the JSON 404".
- A `prefix.test.ts` (or a block in `media.test.ts`):
  - A local item's `imageURL` is `${TEST_BASE}/files/<directory>/<file>` and fetching its path gives `200`.
  - Its `previewURL` is under `${TEST_BASE}/thumbnails/` and fetching it gives `200`.
- Directory names: an app whose directories are named `hydrus` and `thumbnails` serves their files under
  `/api/files/hydrus/...` and `/api/files/thumbnails/...`, while `GET /api/hydrus` still reaches the router and a
  thumbnail still comes from the cache.
- Startup sync (in `test/unit/startupService.test.ts`, where stored paths are already checked):
  - Sync once, then set the rows' `imageURL` back to the old `/<directory>/<file>` form by hand.
  - Sync again. The rows hold `/files/<directory>/<file>` and the files count as unchanged, not rehashed: the hash
    job sees nothing new.
- Thumbnail fallback: the redirect `Location` is under `${TEST_BASE}` (already covered by `hydrusFiles.test.ts` line 110
  once its assertion moves to `TEST_BASE`).

Run `npm test` until green.

### 5. Docs and messages

- `routes/media.ts` line 96 and any other error message naming a route: add `/api` (grep `error: \`` and
  `createError(` for `/media`, `/user` and similar).
- README:
  - Under "Endpoints", say once that every endpoint and file URL is under `/api`, and that media files are served
    at `/api/files/<directory>/<file>`.
  - Prefix the route column of the "All Endpoints" table, each section's example URLs and the request examples.
  - Section headings (`#### /media`) can stay as they are.
  - Update the Configuration notes that mention `/thumbnails` and the directory paths.
- Doc comments in `routes/`, `service/` and `api-types/` that name endpoints stay as they are (spec).

## Tasks: mimi

### 6. API base URL

- `src/env.ts`: the schema builds a `URL`, clears `search` and `hash`, strips trailing slashes from the result, and
  returns `origin + pathname` (so `http://localhost:3000/api/` gives `http://localhost:3000/api`). Update its
  description.
- `src/lib/api/client.ts` `buildURL`: `new URL(baseURL.replace(/\/+$/, '') + path)`, then add the query as today.
  `ClientOptions.baseURL`'s comment says it may have a path. The `LOGIN_PATH` comparison is on the relative path, so
  it is unaffected.
- `.env.example` becomes `PUBLIC_API_URL=http://localhost:3000/api`, and so does your local `.env`. It is not
  tracked, but nothing runs without it.

### 7. Tests and docs

- `src/lib/api/client.spec.ts`: `BASE` becomes `http://api.test/api`. Add a test that a base with a trailing slash
  gives the same URLs, and one that a login `401` is still recognised with a path in the base. Check
  `src/lib/api/rank.spec.ts`'s `BASE` too.
- Fixture URLs (`http://api.test/thumbnails/...`, `/pictures/...`) are opaque data: leave them.
- `CLAUDE.md`: the multi-user exemption list gains `/api` (`POST /api/user/login`, `POST /api/user`, `/api/status`,
  `/api/external`, `GET /api/hydrus/files/:hash`, `/api/thumbnails`, `/api/files/...`). The single-user and
  multi-user prose that names `POST /user` and `PUT /user` gets the prefix too.
- Leave the stale `"fixtures"` npm script (it points at a missing `scripts/capture-fixtures.ts`) alone. It's
  unrelated; mention it in the summary.
- `npm test`, `npm run check`, `npm run lint` (then `npm run format` if needed).

## Verification

1. **Both suites:** `npm test` in each repo, plus `npm run check` and `npm run lint` in `mimi`, and `npm run build` in
   `mimi-api` (confirms the build works without the asset copy).
2. **Live check on a scratch copy.** The first start of the new API rewrites every stored `imageURL` in whatever
   database it opens, so the live check uses a `VACUUM INTO` copy of the live database on port 3001, never the live
   one. Then:
   - The startup log shows the directories as unchanged, with no rehashing.
   - `SELECT imageURL FROM Local LIMIT 5` on the copy shows `/files/hydrus/...`.
   - `GET http://localhost:3001/api/status` answers, and `GET /media` and `GET /` answer the JSON 404.
   - Run the front end with `PUBLIC_API_URL=http://localhost:3001/api` on port 5174. With Playwright, load
     `/media`, confirm thumbnails and a full image or video load, open search suggestions, and load `/rank`. Check
     the network requests all go to `/api/...`.
   - If Hydrus is running, also check that a loaned item's file loads from `/api/hydrus/files/...`.
   - Stop both servers and delete the copy (with its `-wal` and `-shm` files).
3. **Your live database.** The first `npm run api` after this change moves the live rows to `/files/...`. That is
   intended, and reversible: going back to the old code moves them back at its next start, since sync compares
   stored paths against computed ones either way.

## Wrap-up

- Write `summary.md` beside this file: what changed in each repo, bugs found and fixed, test counts, and the
  scratch-copy results.
- Update the idea doc's "Order of work" to mark step 1 done.
