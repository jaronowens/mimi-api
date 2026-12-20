# Summary: `/api` route prefix

Implemented 2026-12-20 from [implementation.md](implementation.md), in one session with no subagents. Both repos are
changed and uncommitted. Each side is broken without the other, so land them together.

## What changed

### mimi-api

- **One router under `/api`.** `createApp` mounts the thumbnail cache, the media directories and every route on
  `express.Router()`, then `app.use(API_PREFIX, api)`. App-wide middleware, the 404 handler and the error handler
  stay on `app`, so anything outside `/api` gets the JSON `404`.
- **Media files at `/api/files/<directory>/<file>`.** `filePath` (`service/localFileService.ts`) stores
  `/files/<directory>/<file>`. Existing rows are moved by startup sync, with no migration and no rehashing.
- **One place adds the prefix.** `absoluteURL` (`util/requestURL.ts`, which now exports `API_PREFIX`) builds
  `<base>/api<path>` for local files, thumbnails, loaned files and the thumbnail fallback's redirect.
- **Directory names are free.** `RESERVED_DIRECTORY_NAMES` is gone. A directory can be called `hydrus`, `thumbnails`
  or any route name without shadowing anything.
- **Home page and pug removed:**
  - `routes/index.ts`, `views/`, `public/` and `scripts/copy-assets.js` are deleted.
  - The view engine setup and the error handler's pug branch are gone; errors are always JSON.
  - The `pug` dependency is removed, and `npm run build` is now `clean` + `tsc`.
- **Docs:**
  - The README's Endpoints section opens with a note that everything is under `/api`.
  - The All Endpoints table, the `curl` examples, `Location:` mentions, example URLs, the auth note on static files
    and the loaned `imageURL` all carry the prefix.
  - The build-time asset copy sentence is gone.

### mimi

- **`src/env.ts`.** `PUBLIC_API_URL` keeps its path. The query, the hash and any trailing slash are dropped.
- **`src/lib/api/client.ts`.** `buildURL` appends the path to the base instead of resolving it, which would have
  dropped `/api`.
- **Config.** `.env.example` and your local `.env` are now `http://localhost:3000/api`.
- **`CLAUDE.md`.** A new "API Paths" section, and the auth list uses `/api` paths.

## Bugs found and fixed

1. **`Location` headers and the tag `url` field lacked the prefix.** They were root-relative paths built by hand,
   not through `absoluteURL`, so the plan's list of URL sites missed them:
   - `POST /collection`, `POST /search`, `POST /user`, `PUT /user/apps/:appID`
   - `POST`/`PUT /tags/:tagName`, whose `url` is both the `Location` header and a body field (`TagRef.url`)

   The rewritten tests caught them, and all now start with `API_PREFIX`. The client doesn't read either today.
2. **Error messages named old paths:** the deleted-media `409` ("Restore it with DELETE /media/deleted/..."),
   `GET /hydrus/files/:hash`'s `404` and the buy route's "PUT /hydrus" hint. All are prefixed now.
3. **The live `hydrus` directory collision** (found while drafting the spec) is fixed by the `/files` segment, and a
   regression test covers it.

## Tests

- **mimi-api: 1338 passing** (1336 before the change).
  - 1,120 request-path literals were rewritten by a one-off script: integration tests, the helpers, and two unit files
    that call the app (`perceptualHash`, `thumbnailJob`). A grep afterwards found no unprefixed request paths besides
    the deliberate old-path list.
  - `TEST_BASE` (`${TEST_ORIGIN}/api`) was added to the helpers for URL assertions.
  - New and changed tests:
    - `test/integration/prefix.test.ts`: local URLs under `/api` and both served; directories named `hydrus` and
      `thumbnails` don't shadow the router or the cache.
    - `errors.test.ts`: old root paths, `/`, `/api` and `/api/nope` give the JSON 404, replacing the pug test.
    - `startupService.test.ts`: any safe name is valid; old stored paths move to `/files/...` without rehashing.
    - Removed: `status.test.ts`'s "does not gate the home page".
  - `npx tsc -p test --noEmit` is clean.
- **mimi: 233 passing** (one new: a base path with or without trailing slashes). `npm run check` reports 0 errors,
  and `npm run lint` is clean.

## Live check (scratch copy of the live database, port 3001)

- **Startup:** `hydrus: 0 new, 0 changed, 670 unchanged`, with no hashing. All 670 `Local` rows moved to
  `/files/hydrus/...`.
- **URLs with curl:** a local file and its thumbnail gave `200`, and so did a loaned file
  (`/api/hydrus/files/<hash>`) and its thumbnail, with Hydrus online. `/`, `/media`, `/status` and the old
  `/hydrus/1015.jpg` gave the JSON `404`.
- **Front end with Playwright** (port 5174, `PUBLIC_API_URL=http://localhost:3001/api`):
  - `/media` loaded all 100 thumbnails with none broken, and the tiles link to `/api/files/hydrus/...`.
  - Tag suggestions (`/api/tags?search=tent`) worked.
  - `/rank` loaded its matchup and exclusions.
  - Every request went to `/api/...`. The only console error was the dev server's missing `favicon.ico`.
- Both servers were stopped and the copy deleted afterwards. The copy's server shared the normal thumbnail cache
  (`db/thumbnails`), which is keyed by hash, so nothing there differs from what the live server would make.

## Notes

- **Your live database moves on its next start.** The first `npm run api` rewrites the live rows to `/files/...`.
  It's reversible: the old code moves them back on its own next start.
- **Doc comments were left as they are**, as the spec says. They name endpoints (`GET /media/:id`), not URLs.
- **Some working files have mixed line endings.** A few lines were added with LF in CRLF working files
  (`autocrlf=true`, `eol=lf` in `.gitattributes`). Git normalizes them on commit.
- **A stale npm script, unrelated:** `mimi`'s `"fixtures"` script points at `scripts/capture-fixtures.ts`, which
  doesn't exist.
