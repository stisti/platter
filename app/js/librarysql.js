// Library SQL: SQL over the library, for the Query page and smart playlists.
//
// It keeps the SQL copy (an in-memory SQLite database filled from the built
// library, the playlists and the covers; see sqlrows.js and sqldb.js) fresh,
// holds the owner's setup SQL and saved queries, and reads a result as songs,
// albums or a plain table. A smart playlist's songs are its query's result,
// read here as songs (playlistSongs).
//
// Nothing tells it to refill: it listens for `change` on the library state,
// the playlists and the covers, and the next query refills the tables. Refills
// are lazy, so a scan that adds a hundred covers costs nothing until a query
// runs. SQLite itself (~1.5 MB) is only started by the first query.

import { loadSqlite as defaultLoadSqlite, LibraryDatabase, QueryError } from './sqldb.js';
import { libraryRows } from './sqlrows.js';
import { serial } from './serial.js';

/**
 * @import { Library, Track, Album } from './library.js'
 * @import { PlaylistRecord } from './sqlrows.js'
 */

/** Where saved queries and the setup SQL are kept (IndexedDB `kv` in the app). */
const SAVED_KEY = 'savedQueries';
const SETUP_KEY = 'sqlSetup';

/** @typedef {{ name: string, sql: string }} SavedQuery */

/**
 * What to tell the owner about an error from run() or playlistSongs(): the
 * QueryError's own message (an error in the SQL, or a query that cannot be a
 * smart playlist's), or that SQLite could not be started.
 * @param {unknown} err
 * @returns {string}
 */
export function explainSqlError(err) {
  if (err instanceof QueryError) return err.message;
  const message = err instanceof Error ? err.message : String(err);
  return `SQLite could not be started: ${message}`;
}

/**
 * Small settings storage: IndexedDB `kv` in the app (`kvStore` in db.js), a Map in tests.
 * @typedef {object} KeyValueStore
 * @property {(key: string) => Promise<any>} get
 * @property {(key: string, value: any) => Promise<unknown>} put
 */

/**
 * A query's result, read for the Query page.
 * @typedef {object} QueryResult
 * @property {string[]} columns
 * @property {any[][]} rows
 * @property {boolean} truncated  stopped at sqldb's MAX_ROWS
 * @property {number} ms  how long SQLite took
 * @property {'songs'|'albums'|'table'|'none'} kind
 *   songs: a `path` column; albums: `album_key` and no `path`; none: no result columns at all
 * @property {Track[]} [tracks]  songs: the library's tracks, each once, in result order
 * @property {number} [missing]  songs: distinct paths that are not in the library
 * @property {Album[]} [albums]  albums: the library's albums, each once, in result order
 */

export class LibrarySql {
  /**
   * @param {object} o
   * @param {EventTarget & { current: Library }} o.library  Library state
   * @param {EventTarget & { list: PlaylistRecord[] }} o.playlists
   * @param {EventTarget & { has(albumKey: string): boolean }} o.covers
   * @param {KeyValueStore} o.kv
   * @param {() => Promise<any>} [o.loadSqlite]  starts SQLite (Node tests pass the .wasm bytes)
   */
  constructor({ library, playlists, covers, kv, loadSqlite = defaultLoadSqlite }) {
    this.library = library;
    this.playlists = playlists;
    this.covers = covers;
    this.kv = kv;
    this.loadSqlite = loadSqlite;
    /** @type {SavedQuery[]} by name */
    this.saved = [];
    /** The owner's SQL, run after every fill: genre families of their own, views, anything. */
    this.setup = '';
    /** @type {Error|null} what the setup SQL failed with at the last fill */
    this.setupError = null;
    /** @type {Promise<LibraryDatabase>|null} */
    this._ready = null;
    /** @type {LibraryDatabase|null} */
    this._db = null;
    this._stale = true;
    this._serial = serial();
    const stale = () => {
      this._stale = true;
    };
    for (const source of [library, playlists, covers]) source.addEventListener('change', stale);
  }

  /** Reads the saved queries and setup SQL. Never rejects: unreadable ones are left out. */
  async init() {
    try {
      const [saved, setup] = await Promise.all([this.kv.get(SAVED_KEY), this.kv.get(SETUP_KEY)]);
      this.saved = Array.isArray(saved) ? sortByName(saved.filter((q) => q && typeof q.name === 'string' && typeof q.sql === 'string')) : [];
      this.setup = typeof setup === 'string' ? setup : '';
    } catch {
      // the Query page works without them
    }
  }

  /**
   * Saves `sql` under `name`, replacing a query of the same name. This,
   * deleteQuery and setSetup change nothing if the store refuses, and reject.
   */
  saveQuery(name, sql) {
    return this._saveQueries((saved) => [...saved.filter((q) => q.name !== name), { name, sql }]);
  }

  deleteQuery(name) {
    return this._saveQueries((saved) => saved.filter((q) => q.name !== name));
  }

  /** @param {(saved: SavedQuery[]) => SavedQuery[]} change */
  _saveQueries(change) {
    return this._serial(async () => {
      const saved = sortByName(change(this.saved));
      await this.kv.put(SAVED_KEY, saved);
      this.saved = saved;
    });
  }

  /** Replaces the setup SQL; the next query runs on tables refilled with it. */
  setSetup(sql) {
    return this._serial(async () => {
      await this.kv.put(SETUP_KEY, sql);
      this.setup = sql;
      this._stale = true;
    });
  }

  /**
   * Runs the owner's SQL on the SQL copy, refilling it first if anything it is
   * made from changed. Throws QueryError for an error in the SQL; any other
   * error means SQLite could not be started (the next run tries again).
   * @param {string} sql
   * @returns {Promise<QueryResult>}
   */
  async run(sql, { readOnly = false } = {}) {
    const db = await this._database();
    const started = performance.now();
    const result = db.run(sql, { readOnly });
    const ms = performance.now() - started;
    return { ...result, ms, ...readResult(this.library.current, result) };
  }

  /**
   * A smart playlist's songs: what its query returns, in the order it returns
   * them, read as the Query page reads a list of songs. A result that is not a
   * list of songs (no `path` column) is an error, like an error in the SQL:
   * the playlist must not quietly look empty. Throws QueryError for both; any
   * other error means SQLite could not be started.
   * @param {string} sql
   * @returns {Promise<{ tracks: Track[], missing: number, truncated: boolean }>}
   */
  async playlistSongs(sql) {
    // Only reading: the query runs again on every open and play, on the same
    // tables, so one that made a view or deleted rows would answer differently
    // (or fail) the next time, and change what other queries see.
    const result = await this.run(sql, { readOnly: true });
    if (result.kind !== 'songs') {
      const returns = result.columns.length ? `returns the columns ${result.columns.join(', ')}` : 'returns no columns';
      throw new QueryError(`A smart playlist's query must return a path column; this one ${returns}.`);
    }
    return { tracks: result.tracks, missing: result.missing, truncated: result.truncated };
  }

  /** The tables and views (with the owner's own); empty until SQLite has started. */
  schema() {
    return this._db?.schema() ?? [];
  }

  /** SQLite, started on first use, with tables as fresh as their sources. */
  async _database() {
    this._ready ??= this.loadSqlite().then((sqlite3) => new LibraryDatabase(sqlite3));
    try {
      this._db = await this._ready;
    } catch (err) {
      this._ready = null; // try again next time (it may have failed offline)
      throw err;
    }
    if (this._stale) {
      const rows = libraryRows(this.library.current, { playlists: this.playlists.list, hasCover: (key) => this.covers.has(key) });
      this.setupError = this._db.fill(rows, { setup: this.setup });
      this._stale = false;
    }
    return this._db;
  }
}

/** @param {SavedQuery[]} queries */
function sortByName(queries) {
  return queries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
}

/**
 * What a result is a list of, and those songs or albums from the library.
 * @param {Library} lib
 * @param {{ columns: string[], rows: any[][] }} result
 * @returns {Pick<QueryResult, 'kind'|'tracks'|'missing'|'albums'>}
 */
function readResult(lib, { columns, rows }) {
  if (!columns.length) return { kind: 'none' };
  if (columns.includes('path')) {
    const at = columns.indexOf('path');
    const seen = new Set();
    const tracks = [];
    let missing = 0;
    for (const row of rows) {
      const path = row[at];
      if (seen.has(path)) continue;
      seen.add(path);
      // A duplicate copy is in the library too (it is only left out of the
      // lenses), so it plays, as it does in a playlist of chosen songs.
      const track = lib.tracks.get(path);
      if (track) tracks.push(track);
      else missing++;
    }
    return { kind: 'songs', tracks, missing };
  }
  if (columns.includes('album_key')) {
    const at = columns.indexOf('album_key');
    const albums = [...new Set(rows.map((row) => row[at]))].map((key) => lib.albums.get(key)).filter(Boolean);
    return { kind: 'albums', albums };
  }
  return { kind: 'table' };
}
