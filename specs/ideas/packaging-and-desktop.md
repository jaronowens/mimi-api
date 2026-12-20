*Written by Claude (2026-12-20) from a conversation about whether Mimi's front end (`mimi`) and back end
(`mimi-api`) could one day be packaged to run together, possibly as a desktop app. A record of the options and the
decisions so far, not a spec. The first concrete step is specs/23-api-route-prefix.*

# Packaging Mimi: one server, and maybe a desktop app

The API and the front end were built as separate projects, and that split has been worth it: it kept the API's
contract honest. The question here is whether, once development is further along, they can also be **delivered**
together: one thing to install and start, running on one machine, ideally as a desktop app.

Short answer: yes, and Mimi is well placed for it.

## Why it's feasible

- **Both halves are Node.** The API is Express 5 on Node; the front end is SvelteKit, built with Vite.
- **The database is a file.** SQLite (`DATABASE_PATH`), not a database server, so there is no second service to
  install, start or bundle.
- **The front end is client-rendered.** `mimi`'s root `+layout.ts` sets `ssr = false`: the token lives in
  `localStorage` and every page renders in the browser. So the front end can be built to plain static files
  (`adapter-static` with an `index.html` fallback) that any web server can serve.
- **The API is configured through the environment.** `DATABASE_PATH`, `DIRECTORIES_FILE`, `THUMBNAIL_DIR` and `PORT`
  already let a wrapper put its data wherever it likes, with no code changes.
- **Media URLs follow the request's host** (`util/requestURL.ts`), so they work same-origin and from other devices.

The main hurdle is native modules: `sharp` and `sqlite3` are compiled add-ons, which matters for Electron (below).

## Path 1: one local server

Express serves the built front end next to the API:

- The front end's build output is served with `express.static`, plus a catch-all that answers client routes
  (`/media`, `/rank`, `/login`, ...) with `index.html`.
- The API lives under a prefix, `/api`, so the two never claim the same URL.
- One process, one port, one start command. The front end and API share an origin, so CORS stops mattering.
- LAN access comes for free: a phone on the same network uses the same server.

This is useful by itself, and it's also exactly what a desktop wrapper would run.

### The one blocker: URL collisions

The API's routes sit at the root today (`/media`, `/user`, `/rank`, ...), and so do the client's pages (`/media`,
`/login`, `/rank`). Served from one origin, a browser visit to `/media` would be ambiguous. Media directories are
mounted at the root too (`/<directory name>`), so a directory named `rank` would shadow a page.

Two fixes were considered:

- **Move the API under `/api`.** Clean, and a breaking change only for the API's one consumer. **Chosen.**
- Serve the client under a base path such as `/app` (SvelteKit's `paths.base`). Leaves the API alone, but gives
  uglier URLs.

It is the only part of this plan that gets harder the longer it waits, so it's being done first:
specs/23-api-route-prefix.

## Path 2: a desktop app with Electron

Electron is a natural fit because its main process **is** Node:

- **Running the API.** The main process starts the Express server (in-process, or in an Electron `utilityProcess`)
  and opens a `BrowserWindow` on `http://localhost:<port>`. That is Path 1 in a window.
- **Data.** The wrapper points `DATABASE_PATH`, `THUMBNAIL_DIR` and `DIRECTORIES_FILE` at
  `app.getPath('userData')`, the normal per-user app-data folder.
- **What it adds:** a native folder picker for media directories instead of editing `directories.json` by hand; a
  tray icon, menus and start-on-login; and optionally no open network port at all.
- **Native modules.** `sharp` and `sqlite3` must be rebuilt for Electron's Node version. Electron Forge or
  electron-builder do this with `@electron/rebuild`, but it is the usual source of packaging trouble.
- **Size.** Roughly 100-200 MB installed, since Electron ships its own Chromium.

### Alternatives

- **Tauri.** Much smaller, since it uses the system webview (WebView2 on Windows). But its back end is Rust, so the
  Node API would run as a bundled "sidecar" executable, and making one executable from a Node app with native
  modules like `sharp` and `sqlite3` is awkward. With an all-Node stack, Electron is the better fit.
- **An installable web app (PWA).** The cheapest option: a manifest lets the browser install Mimi into its own
  window. It still needs the server running, so it complements Path 1 rather than replacing it.

## Repos: separate for now

With Express serving the client, one repo is possible, but not required. What matters is the direction of
dependency:

- **The API never depends on the client.** It serves whatever folder a setting (say `CLIENT_DIR`) names, or no
  client at all. It stays a standalone REST server any front end could use.
- **The client depends only on the API's contract:** its URLs and `@mimi/api-types`.

With that boundary, they can be delivered separately or together however the code is stored. Thinking of the two
as `mimi-client` and `mimi-api` is the right model.

| | Separate repos (now) | One repo with npm workspaces |
| --- | --- | --- |
| Coupling today | Already implicit: `npm run api` and `@mimi/api-types` assume the repos sit side by side | Explicit and reliable |
| Changes that touch both sides | Two commits that must stay in sync | One commit |
| Bundled build | A script reaches into the other repo | One build script |
| Independent releases | Natural | Possible, more ceremony |

**Decision (2026-12-20): keep the repos separate.** Reconsider when the bundled build starts. The side-by-side
dependency, changes that touch both sides and a combined build all point toward workspaces (`packages/api`,
`packages/client`, `packages/api-types`). Merging later is cheap: `git subtree` or `git filter-repo` keep both
histories.

## Keeping the door open

Habits that keep both paths possible, starting now:

1. **Everything the API serves lives under `/api`:** routes, thumbnails, media files and loaned Hydrus files
   (specs/23-api-route-prefix).
2. **The client accepts an API base with a path.** `mimi`'s `PUBLIC_API_URL` must keep its path
   (`http://localhost:3000/api`), and request paths must be joined onto it, not resolved against it. Later it can also
   accept "same origin" for the bundled build. Both changes are in specs/23-api-route-prefix's front-end section.
3. **The client stays client-rendered.** No `+page.server.ts` or other server-only SvelteKit features, so the static
   build stays possible.
4. **Configuration stays in the environment**, so a wrapper can redirect paths without code changes.
5. **Decide how exposed a bundled server is.** Registration (`POST /user`) is open to anyone who can reach the server.
   A desktop build should probably listen on `localhost` only by default, with LAN access as a deliberate opt-in.

## Order of work

1. ~~Move the API under `/api` (specs/23-api-route-prefix), with the matching front-end changes.~~ **Done
   2026-12-20** (see its summary.md).
2. **Path 1:** a `CLIENT_DIR` setting in the API, the front end built with `adapter-static`, a same-origin API URL,
   and a non-`/api` fallback to `index.html`.
3. **Path 2:** an Electron wrapper around Path 1, if a desktop app is still wanted.
