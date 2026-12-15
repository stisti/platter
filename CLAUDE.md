# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Platter is a music player PWA for a Chromebook: it reads music from a user-chosen folder (usually a removable USB drive) via the File System Access API and keeps its library index, covers and playlists in IndexedDB. README.md is the authoritative user and developer doc; this file covers what you need to change the code safely.

## Commands

No build step — `app/` is served as-is. The one runtime dependency, SQLite WASM for the Query page, is vendored in `app/vendor/sqlite/` (README "Development" says how to update it). Node >= 20; the dev dependencies are `playwright-core`, `typescript` (a checker only: see "Type checking" below), `fast-check` (property tests) and `eslint` (with `@eslint/js` and `globals`).

```sh
npm start                     # dev server on http://localhost:7373 (PORT=… to change)
npm test                      # unit tests: node --test test/*.test.mjs
npm run test:e2e              # real app in headless Chromium, serial
npm run typecheck             # tsc over the JSDoc types of the modules in tsconfig.json; emits nothing
npm run lint                  # ESLint (recommended rules) over app/, test/, scripts/*.mjs; no JS formatter
npm run lint:rip              # ruff check + ruff format --check over scripts/rip
npm run format:rip            # ruff format the ripper (single quotes, 120 columns: settings in scripts/rip/pyproject.toml)
npm run test:all              # unit + typecheck + lint + rip + lint:rip + e2e
node --test test/library.test.mjs                        # one file
node --test --test-name-pattern='various' test/*.test.mjs  # tests matching a name
node scripts/scan-dir.mjs /path/to/music --albums        # how the library logic reads a real folder
PROPERTY_RUNS=5000 node --test test/*.property.test.mjs  # property tests with more inputs; PROPERTY_SEED=… repeats a failure
npm run fuzz:parsers -- --ref main  # after refactoring a tag parser: do FLAC/MP3/M4A parsers read ~15k damaged files exactly as at that git ref?
npm run rip -- --info         # CD ripper (Python via uv, Linux only); --info looks the disc up without ripping
npm run test:rip              # ripper + year tool unit and property tests (needs uv; in test:all and PR CI, not in npm test)
npm run test:rip -- -k gnudb  # ripper tests matching a name (pytest; other pytest options work too)
npm run years -- lookup       # find original release years for old rips; writes a plan, changes nothing
```

The CD ripper (`scripts/rip/platter_rip.py`) is separate from the web app: Chrome cannot read audio CDs, and the ChromeOS Linux kernel has no CD driver (no `/dev/sr0`/`/dev/sg*`), so it sends SCSI commands through `/dev/bsg/*` with the SG_IO v4 ioctl. Its deps (and ruff, a dev dependency) are in `scripts/rip/pyproject.toml` + `uv.lock` (add with `uv add --project scripts/rip`). Its tests are plain pytest (`scripts/rip/test_*.py`): `assert`, fixtures and `parametrize`, grouped in `Test…` classes; shared fixtures (`kitaro`, a real disc's TOC; `logs`; `sleeps`, which stubs `time.sleep`) are in `conftest.py`, shared fakes (`FakeDrive`, `Clock`) in `helpers.py`. `scripts/rip/platter_years.py` shares that environment and the ripper's MusicBrainz code: it adds `ORIGINALDATE` to existing files (the only code that modifies files already on the drive; it rewrites each file via a verified local copy and never changes existing tags). It rips into `~/.cache/platter-rip/` and copies the finished album into the music folder (`$PLATTER_MUSIC_DIR` or `--dest`) — only FLAC + `cover.jpg`; the app finds them on rescan. Then, if the user set `backup_command` in `~/.config/platter-rip.json` (or passed `--backup`), it runs that command on the new album folder: split with `shlex`, never through a shell, `%s`/`%r` filled in per word. README "Ripping CDs" documents it. Its property tests (`scripts/rip/test_*_properties.py`, Hypothesis, the `dev` dependency group, which `npm run rip`/`years` skip; settings in `conftest.py`, disc generators in `strategies.py`; patch with `mock.patch` inside a `@given` test, not `monkeypatch`, which Hypothesis would share between examples) state the rules of the TOC and disc IDs, AccurateRip, the reader (a track reported clean is exactly what the disc holds), names, the backup command, GnuDB parsing, MCDI, name matching, the plan file and album grouping. A failure prints a `@reproduce_failure` line; don't retry it away.

- Use `http://localhost:7373`, not `penguin.linux.test`: Chrome only grants folder access on localhost or HTTPS.
- E2E tests need a Chromium (`$CHROME_PATH`, a Playwright download via `npx playwright-core install chromium`, or a system one — see `scripts/find-chrome.mjs`). Without one they are **skipped** locally but **fail** when `CI` is set.
- Linters: ESLint for the JavaScript (`eslint.config.js`, globals per place the code runs: browser, service worker, Node), ruff for the ripper's Python (lint and format). Both run in PR CI and must pass. Disable a rule only on the line it is wrong for, with the reason (`-- why` / `# noqa: X  # why`).

## Architecture

**Pure modules vs. browser modules.** The data logic is written to run unchanged in both the browser and Node, which is how unit tests and `scripts/scan-dir.mjs` exercise it:

- Pure (Node-importable): `bytes.js`, `flac.js` / `mp4.js` / `id3.js` (tag parsers), `tags.js` (file → track record, falling back to the path), `library.js` (track records → albums/artists/genres/search), `coverpick.js`, `scanner.js` (takes a directory handle and an injected `readTrack`), `sync.js` (Library sync: the rules around a scan; takes an injected track store and cover builder), `librarystate.js` (Library state: the current library and every change to it), `queue.js`, `eq.js` (equalizer bands, presets, and the filter maths Web Audio uses), `genres.js` (genre → families), `sqlrows.js` (SQL schema + built library → table rows), `sqldb.js` (lazily `import()`s the vendored SQLite; Node tests pass the `.wasm` bytes via `test/helpers/sqlite.mjs`), `librarysql.js` (Library SQL: the SQL copy kept fresh, setup SQL, saved queries, results read as songs/albums), `playlists.js` (Playlists: the records through an injected store, and Playlist songs for both kinds).
- Browser-only: `db.js` (IndexedDB), `source.js` (folder handle, permission, drive connected/disconnected), `covers.js`, `player.js`, `equalizer.js` (Web Audio filter chain both `<audio>` elements play through), `update.js`, `main.js` and `ui/`.

Keep new library/tag logic in the pure modules so it stays testable in Node. Tests feed them synthetic media built by `test/helpers/media.mjs` (`buildFlac`, `buildM4a`, `buildId3v2`, `fakeDirectory`, …) rather than fixture files. `test/helpers/fuzz.mjs` damages those files on purpose: `test/parsers-fuzz.test.mjs` requires every parser to give a well-formed result or its own "not a … file" error for each one, and `scripts/fuzz-parsers.mjs` compares the parsers against those at an earlier git ref. Property tests (`test/*.property.test.mjs`, fast-check set up by `test/helpers/fc.mjs`; library data generators in `test/helpers/arbitrary.mjs`) state the rules of `library.js`, `queue.js` (model-based, `fc.commands`), `eq.js`, the tag readers and `sync.js`; a new rule of one of those belongs there. They run with a new random seed each time, so a failure in CI is a real counterexample: reproduce it with the printed seed (`PROPERTY_SEED`), don't retry it away.

**Data flow.** `scanner.js` walks the folder and reads only new or changed files (same size + mtime + `TRACK_VERSION` → reuse the stored record). `sync.js` (`syncLibrary`) wraps each scan: it saves records in the `tracks` store (keyed by path) batch by batch, applies the removal guard, rebuilds the whole in-memory library with `buildLibrary`, builds covers, and resolves with an outcome (never throws for a vanished drive). `librarystate.js` (`LibraryState`, `app.library`) holds the library being shown (`app.lib` reads it) and is the only way to change it: `load()`, `sync()` (runs `syncLibrary`, one at a time) and `learnDuration()` (a length the player learned). A built library is never edited in place: a change saves the record and rebuilds the in-memory index, and a `change` event with a reason tells `main.js` to render; whatever derives from the library (the SQL copy, album totals) sees a new object. Node tests for both use `memoryTrackStore()` (`test/helpers/trackstore.mjs`). Album/artist identity uses `keyOf()` (case/whitespace-insensitive); search uses `searchForm()` (also ignores accents and punctuation).

- **Changing a track outside a scan?** Add a method to `LibraryState` (like `learnDuration`); never set fields on a `Track` from `app.lib`.

- **Changing how a track record is derived from a file?** Bump `TRACK_VERSION` in `app/js/tags.js`, or existing libraries keep the old records forever (unchanged files are never re-read).
- **IndexedDB schema** lives in `db.js` (`tracks`, `covers`, `playlists`, `kv`). Changing stores requires bumping `DB_VERSION` and handling upgrade.

**The drive can vanish at any moment** — this is a core design constraint, not an edge case. A scan interrupted by the drive disappearing throws `ScanInterrupted` and must never remove tracks from the library; playback pauses and keeps its place; the library must stay browsable offline. Preserve these behaviours; the e2e suite tests them.

**E2E harness** (`test/e2e/harness.mjs`) simulates the drive with a folder in the browser's origin-private file system (OPFS), which yields real `FileSystemDirectoryHandle`s; "unplugging" deletes that folder. It fails tests on any page error or `console.error`.

**Type checking.** JavaScript with JSDoc types, checked by `tsc` (TypeScript 7, `strict` off) for the modules listed in `tsconfig.json` `include`: the pure ones and `equalizer.js`. Shared types: `TrackRecord` in `tags.js`; `Track`, `Album`, `Artist`, `Genre`, `Library` in `library.js`; import them with `/** @import { Library } from './library.js' */`. When you change a record or library shape, update the typedef too. Never import the vendored SQLite by a literal path (see `SQLITE_MODULE` in `sqldb.js`): tsc would follow it and check that generated code. To bring a browser module under the check, add it to `include` and fix what tsc reports.

**SQL queries** (`#/query`, `ui/query.js`). Library SQL (`librarysql.js`, `LibrarySql`, `app.sql`) fills an in-memory SQLite from the *built* library (`libraryRows(lib)`), not from stored records. It listens for `change` on Library state, playlists and covers itself and refills lazily, on the next `run()`; nothing in `main.js` tells it to. Anything new that the tables are filled from must be an `EventTarget` it listens to, too. `run()` also reads the result: a `path` column is songs (`tracks`, `missing`), `album_key` is albums; `ui/query.js` only draws. Node tests (`test/librarysql.test.mjs`) use the real SQLite, a memory kv and plain `EventTarget`s. Schema changes go in `SCHEMA` and `COLUMNS` in `sqlrows.js` together (`test/sqldb.test.mjs` checks they agree) and in README "Queries". SQL errors are shown inline as `QueryError`, never logged. **Playlists** (`playlists.js`, `Playlists`, `app.playlists`) own what a playlist plays: `songs(id)` (Playlist songs: `{ tracks, missing, truncated, problem }`, never rejects) for both kinds, and `entries(id)` for the rows of a playlist of chosen songs. Views and menus ask it; they never look paths up in `app.lib` or run a playlist's query themselves, and only `app.playlistTracks` turns a `problem` into a toast. Songs are added only to `playlists.addable`. A song plays if its path is in the library, duplicate copies too. Node tests (`test/playlists.test.mjs`) use `memoryPlaylistStore()`, Library state and the real SQLite. **Smart playlists** (issue #7) are playlist records with a `sql` field and empty `tracks` (`isSmart()` in `playlists.js`, only for choosing what to draw); their songs come from the `songsOfQuery` function (a query in, its songs out) `main.js` points at `app.sql.playlistSongs(sql)` (Library SQL is made with the playlists, so they can't take it directly), which throws `QueryError` for a result without a `path` column. `createSmart` and `setSql` refuse such a query (`{ problem }`). The songs are looked up only when the playlist is opened or played (the sidebar and Playlists grid never run the query). SQL error wording for the owner is `explainSqlError()` in `librarysql.js`. Smart playlists have no rows in `playlist_tracks`, so a query cannot see its own result. Saved queries and setup SQL live in IndexedDB `kv` (`savedQueries`, `sqlSetup`, through `kvStore` in `db.js`); unsaved editor text is in prefs (`querySql`, `querySetupDraft`).

**Equalizer** (`eq.js`, `equalizer.js`, `ui/eqpanel.js`, `player.equalizer`). Nothing touches Web Audio until the equalizer is first switched on; then both `<audio>` elements are routed through one chain for the life of the page (a media element can't be unrouted), and "off" sets every gain to 0 dB. Every play path in `player.js` must `await this.equalizer.wake()` before `el.play()`: an `AudioContext` that isn't running plays the elements silently, and the `silent` event pauses with the "blocked" toast. Volume/mute stay on the elements (they still apply through Web Audio). `responseDb()` uses the Web Audio spec's peaking-filter formulas; the e2e test checks it against `getFrequencyResponse()` and measures real output levels of the 440 Hz test tone through an `AnalyserNode` on `equalizer.output`.

**Offline + updates.** `app/sw.js` is network-first with a cached fallback. `update.js` polls the published `js/version.js` (with `cache: 'no-store'`) to offer a reload banner in long-open windows.

## Invariants enforced by tests

- Adding or removing any file under `app/` → update the `ASSETS` list in `app/sw.js` (`test/assets.test.mjs`).
- The CSP in `index.html` needs `'wasm-unsafe-eval'` for SQLite; without it the Query e2e tests fail.
- `VERSION` in `app/js/version.js` must equal `package.json` `version` (`test/version.test.mjs`). Never edit it by hand; use `npm version patch|minor|major`, which syncs both via `scripts/sync-version.mjs`. `.npmrc` disables npm's auto commit/tag.

## Release / CI

- `pr.yml`: unit tests, typecheck, linters, ripper and e2e tests on every PR.
- `pages.yml`: on push to `main`, deploys `app/` to GitHub Pages **only if the version differs from the live site**. Merging alone publishes nothing; a version bump releases what has accumulated on `main`. Don't bump the version unless asked to release.
