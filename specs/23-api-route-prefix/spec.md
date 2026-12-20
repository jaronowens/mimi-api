*Drafted by Claude (2026-12-20) from a conversation about packaging the front end and API together; see
specs/ideas/packaging-and-desktop.md. All questions answered, see the end.*

Everything the API serves sits at the root of its origin: the routes (`/media`, `/user`, `/rank`, ...), thumbnails
(`/thumbnails/...`) and the media directories (`/<directory name>/<file>`). The front end (`mimi`) has pages at
the same paths (`/media`, `/rank`, `/login`). So the two can't share an origin, and serving the built front end from
Express (Path 1 in the idea doc) is blocked.

The root mounts also collide with each other. The live `directories.json` has a directory named `hydrus`, mounted
at `/hydrus` ahead of the `/hydrus` router. It only works because `express.static` falls through when no file
matches the request.

This spec moves everything the API serves under one prefix, `/api`, and gives media directories their own segment
under it. It's a breaking change. The only consumer is `mimi`, whose matching changes are part of this spec.

## Core model

**One rule: everything the API serves lives under `/api`.** That covers routes, thumbnails, local media files and
loaned Hydrus files. Anything outside `/api` is left for a front end. Until Express serves one, it answers with the
JSON `404`.

**Media directories get a namespace.** Their files move from `/<directory>/<file>` to
`/api/files/<directory>/<file>`, so no directory name can shadow a route, whatever it's called.

**Stored paths stay prefix-free.** `Local.imageURL` keeps a path relative to the API root, now
`/files/<directory>/<file>`. `absoluteURL` (`util/requestURL.ts`) already turns every stored or built path into a URL,
so the prefix is added there and only there.

**No data migration.** Startup sync already rewrites a stored `imageURL` that differs from the one it computes, for
unchanged files (`urlChangedNodes` in `service/localFileService.ts`), and writes the new one for changed files. The
first start after this change moves every readable directory's rows to the new path, with no rehashing.

## What moves where

| Today | After |
| --- | --- |
| `/collection`, `/external`, `/media`, `/status`, `/tags`, `/namespaces`, `/user`, `/user/media`, `/user/apps`, `/apps`, `/search`, `/rank`, `/hydrus` (including `/hydrus/files/:hash`) | The same paths under `/api`: `/api/media`, `/api/hydrus/files/:hash`, ... |
| `/thumbnails/...` | `/api/thumbnails/...` |
| `/<directory>/<file>` | `/api/files/<directory>/<file>` |
| `/` (pug home page), `/stylesheets/style.css` | Removed |
| Anything else | JSON `404`, as today |

Auth doesn't change. Which routes need a token is decided by the `authenticate` middleware on each route, not by
checking paths, so the exemptions (`POST /user/login`, `POST /user`, `/status`, `/external`,
`GET /hydrus/files/:hash`, thumbnails, media files) carry over as they are, under `/api`.

## Design sketch

- **A prefix constant.** `API_PREFIX = '/api'`, exported from `util/requestURL.ts` beside `absoluteURL`. Not
  configurable (see out of scope).
- **One router.** In `createApp`, app-wide middleware stays on `app`: `requestBase`, `cors`, the query parser,
  `morgan`, the body parsers and `cookieParser`. A new `const api = Router()` gets everything that is mounted today
  after them, at the same relative paths:
  - the `/thumbnails` static mount and `thumbnailFallback`
  - the directory mounts, now at `/files/${directory.name}`
  - every route mount, keeping the order that puts `/user/media` and `/user/apps` ahead of `/user`

  Then `app.use(API_PREFIX, api)`. The 404 handler and the error handler stay on `app`, so they also cover paths
  outside `/api`.
- **No route file changes.** Routers declare paths relative to their mount, and `thumbnailFallback` reads `req.path`,
  which is mount-relative too.
- **`filePath`** in `service/localFileService.ts` becomes `/files/<directory>/<file>`, each part still encoded.
- **`absoluteURL`** becomes `${currentBase()}${API_PREFIX}${path}`. This covers every place a URL is made:
  - local files (`service/fileSource.ts`, `mediaService`, `mediaDeletionService`)
  - thumbnails (`service/thumbnailSettings.ts`)
  - loaned files (`hydrusFilePath`)
  - the thumbnail fallback's redirect

  Grep for `currentBase(` and for URLs built by hand in responses, to make sure nothing skips it.
- **`RESERVED_DIRECTORY_NAMES`** (`['thumbnails']`) no longer protects anything, since directories have their own
  segment. Remove it, and with it the comment on the thumbnail mount.
- **Messages.** Error text that names a route, like the deleted-media `409`'s "Restore it with
  DELETE /media/deleted/<hash>", gains the prefix.
- **Docs.** The README's endpoint sections and its "All Endpoints" list say once that every endpoint is under `/api`,
  and their example URLs include it. Doc comments in `routes/`, `service/` and `api-types/` that name endpoints
  (`GET /media/:id`) can stay as they are: they name endpoints, not URLs.

## Front end (`mimi`)

These land with the API change, since neither works without the other:

- **`src/env.ts`.** `PUBLIC_API_URL` keeps its path, so it validates the URL, drops the query, the hash and any trailing
  slash, and stops reducing it to `.origin`. `.env` and `.env.example` become `http://localhost:3000/api`.
- **`src/lib/api/client.ts`.** `buildURL` uses `new URL(path, baseURL)`, which throws away the base's path when
  `path` starts with `/`: `/media` against `http://localhost:3000/api` gives `http://localhost:3000/media`. Join
  instead: `new URL(baseURL + path)`, then add the query.
- **Tests.** `client.spec.ts`'s `BASE` becomes `http://api.test/api`, so every URL assertion covers the join. Add one
  test for a base with a path and one for a base with a trailing slash. Fixture URLs (`api.test/thumbnails/...`) are
  opaque data and can stay.
- **`CLAUDE.md`.** The auth-exemption list and anything else naming endpoints gains `/api`.

## Edge cases

- **A directory that can't be read at startup** keeps its rows with the old path until a later start can read it.
  Its media are unmounted in the meantime, so the stale path is never handed out as a file. Confirm this during
  implementation.
- **URLs saved by clients.** App documents (`/user/apps`) and anything a client keeps in `localStorage` are opaque to
  the API, so absolute URLs saved there break. Mimi's front end saves IDs and hashes, not URLs; check during
  implementation.
- **Browser caches and bookmarks** of old URLs stop working. Thumbnails are cached `immutable` by URL, so the new URLs
  are fetched once again. That is harmless.
- **The scratch API** (a second server on port 3001) works the same way. Its front-end config gains `/api` too.

## Testing

Integration (supertest), rewriting the existing paths under `/api` (31 files, mechanical), plus:

- **Prefix:** a sample of old root paths (`GET /media`, `GET /status`, `/thumbnails/...`) answer `404`; `GET /`
  answers the JSON `404`; an unknown `/api/...` path answers the JSON `404`.
- **URLs:** `imageURL` and `previewURL` for a local item, a thumbnail and a loaned item start with
  `<base>/api/`, and fetching each one works:
  - local files under `/api/files/<directory>/`
  - thumbnails under `/api/thumbnails/`
  - loaned files under `/api/hydrus/files/` (fake Hydrus)
- **Thumbnail fallback:** its redirect `Location` is under `/api`.
- **Directory names:** a directory named `hydrus` and one named `thumbnails` serve their files and don't shadow the
  route or the cache.
- **Startup sync:** a database whose rows hold old `/<directory>/<file>` paths is rewritten to
  `/files/<directory>/<file>` on start, with the files counted unchanged (not rehashed).

Unit: `absoluteURL` adds the prefix, inside a request and with the fallback base.

## Out of scope

- Serving the built front end from Express (`CLIENT_DIR`, the `index.html` fallback): the next step in the idea doc.
- A configurable prefix. One constant is enough until something needs another.
- Compatibility redirects from the old paths.
- Merging the repos.

## Acceptance

- Every route, thumbnail, media file and loaned file is served under `/api`, and nothing is served outside it.
- Media files are served at `/api/files/<directory>/<file>`, and a directory named after a route doesn't shadow it.
- Existing databases need no migration: startup sync moves stored paths without rehashing.
- Every URL in a response is built by `absoluteURL` and includes `/api`.
- `mimi` works against the new API: `PUBLIC_API_URL` keeps its path, and request paths are joined onto it.
- The README and `mimi`'s `CLAUDE.md` describe the new paths.

## Questions and answers (all answered 2026-12-20)

1. ~~**The pug home page and `public/`.**~~ **Answered (2026-12-20): remove them, as recommended.** `GET /` renders a placeholder page ("Express"), and the error handler renders
   pug for `/` only. **Recommendation:** remove them. That means the index route, `views/`, `public/`, the error
   handler's pug branch, the `pug` dependency and the asset copy step for `views` and `public`. `/` belongs to a
   front end now, and `GET /api/status` already says whether the server is up. The alternative is to move the page
   to `/api`.
2. ~~**One change across both repos.**~~ **Answered (2026-12-20): in this spec, landing together, as recommended.** **Recommendation:** implement the `mimi` changes in this spec, landing at the
   same time, since each side is broken without the other. The alternative is a separate `mimi` spec.
3. ~~**Compatibility for old paths.**~~ **Answered (2026-12-20): none, as recommended.** **Recommendation:** none. The only consumer changes in the same step, and
   temporary redirects would keep the root claimed, which is the thing this spec frees. The alternative is
   `308` redirects from the old route paths for a while.
