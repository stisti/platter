// Playlists: the owner's named lists of songs, and what each one plays now.
// A playlist is either a list of chosen songs (track paths relative to the
// music folder, in the owner's order; the same song may be in it twice) or a
// smart playlist, which has a SQL query instead: its songs are whatever the
// query returns at the time, in the query's order, so it has no list of its
// own to add to, reorder or remove from.
//
// Pure: records go through an injected store (`playlistStore` in db.js), the
// library is read from Library state, and a smart playlist's query is run by
// an injected function (Library SQL's playlistSongs). Nothing here touches
// the page: a smart playlist whose query cannot run answers why, and the UI
// decides what to tell the user.

import { explainSqlError } from './librarysql.js';
import { serial } from './serial.js';

/** @import { PlaylistRecord } from './sqlrows.js' */
/** @import { Library, Track } from './library.js' */

/**
 * Where playlist records are saved: IndexedDB `playlists` (`playlistStore` in
 * db.js), or a memory stand-in in tests. Records are copied in and out.
 * @typedef {object} PlaylistStore
 * @property {() => Promise<StoredPlaylist[]>} getAll
 * @property {(playlist: StoredPlaylist) => Promise<unknown>} put
 * @property {(id: string) => Promise<unknown>} delete
 */

/** @typedef {PlaylistRecord & { created: number, updated: number }} StoredPlaylist */

/**
 * What a playlist plays now. `tracks` are its songs in the library, in order;
 * `missing` counts those that are not; `truncated` says a smart playlist's
 * query stopped at the row limit; `problem` says why a smart playlist has no
 * songs at all because its query could not run (null otherwise).
 * @typedef {{ tracks: Track[], missing: number, truncated: boolean, problem: string|null }} PlaylistSongs
 */

/**
 * One song of a playlist of chosen songs, as its page draws it: `track` is
 * null when the path is not in the library (the file may only be on a drive
 * that has not been rescanned), and `position` is its place in the list.
 * @typedef {{ path: string, position: number, track: Track|null }} PlaylistEntry
 */

/** @param {PlaylistRecord} playlist */
export const isSmart = (playlist) => typeof playlist?.sql === 'string';

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const NO_SONGS = Object.freeze({ tracks: [], missing: 0, truncated: false, problem: null });

/**
 * All of the user's playlists: their records, kept in `store`, and the Playlist songs of each.
 * Sends `change` (`detail.id`) after each saved change. A change that cannot
 * be saved rejects with the store's error and changes nothing.
 */
export class Playlists extends EventTarget {
  /**
   * @param {object} o
   * @param {PlaylistStore} o.store  where the records are saved
   * @param {{ current: Library }} o.library  Library state: whose songs a path finds
   * @param {(sql: string) => Promise<{ tracks: Track[], missing: number, truncated: boolean }>} o.songsOfQuery
   *   the songs a smart playlist's query gives (Library SQL's playlistSongs); throws QueryError for
   *   a query that cannot be a smart playlist's, anything else if SQLite could not start
   */
  constructor({ store, library, songsOfQuery }) {
    super();
    this.store = store;
    this.library = library;
    this.songsOfQuery = songsOfQuery;
    /** @type {StoredPlaylist[]} sorted by name */
    this.list = [];
    this._serial = serial();
  }

  /** Reads the saved playlists; if they cannot be read, there are none. */
  async init() {
    try {
      this.list = await this.store.getAll();
    } catch {
      this.list = [];
    }
    this._sort();
  }

  /** @param {string} id */
  get(id) {
    return this.list.find((p) => p.id === id) ?? null;
  }

  /** The playlists songs can be added to: the lists of chosen songs (a query chooses a smart playlist's). */
  get addable() {
    return this.list.filter((p) => !isSmart(p));
  }

  /**
   * What the playlist plays now. Never rejects: a smart playlist whose query
   * cannot run has no songs and a `problem` saying why. A song plays if its
   * path is in the library; a smart query's repeated rows count once.
   * @param {string} id
   * @returns {Promise<PlaylistSongs>}
   */
  async songs(id) {
    const playlist = this.get(id);
    if (!playlist) return NO_SONGS;
    if (!isSmart(playlist)) {
      const entries = this.entries(id);
      const tracks = entries.filter((e) => e.track).map((e) => e.track);
      return { tracks, missing: entries.length - tracks.length, truncated: false, problem: null };
    }
    try {
      const { tracks, missing, truncated } = await this.songsOfQuery(playlist.sql);
      return { tracks, missing, truncated, problem: null };
    } catch (err) {
      return { ...NO_SONGS, problem: explainSqlError(err) };
    }
  }

  /**
   * A playlist of chosen songs, entry by entry, including the songs not in
   * the library. A smart playlist has none.
   * @param {string} id
   * @returns {PlaylistEntry[]}
   */
  entries(id) {
    const playlist = this.get(id);
    if (!playlist || isSmart(playlist)) return [];
    const { tracks } = this.library.current;
    return playlist.tracks.map((path, position) => ({ path, position, track: tracks.get(path) ?? null }));
  }

  /**
   * Why `sql` cannot be a smart playlist's query (it must only read, and give
   * a list of songs), or null if it can.
   * @param {string} sql
   * @returns {Promise<string|null>}
   */
  async queryProblem(sql) {
    try {
      await this.songsOfQuery(sql);
      return null;
    } catch (err) {
      return explainSqlError(err);
    }
  }

  /** A playlist of the songs at `paths`, in that order. */
  create(name, paths = []) {
    return this._create({ name: name.trim() || 'New playlist', tracks: [...paths] });
  }

  /**
   * A smart playlist: its songs are what `sql` returns. A query that cannot
   * be one makes nothing, and `problem` says why.
   * @returns {Promise<{ playlist: StoredPlaylist|null, problem: string|null }>}
   */
  async createSmart(name, sql) {
    const problem = await this.queryProblem(sql);
    if (problem) return { playlist: null, problem };
    const playlist = await this._create({ name: name.trim() || 'New smart playlist', tracks: [], sql });
    return { playlist, problem: null };
  }

  /**
   * Replaces a smart playlist's query. A query that cannot be one changes
   * nothing, and `problem` says why. Anything but a smart playlist is left
   * alone (`playlist` is null, with no problem).
   * @returns {Promise<{ playlist: StoredPlaylist|null, problem: string|null }>}
   */
  async setSql(id, sql) {
    if (!isSmart(this.get(id))) return { playlist: null, problem: null };
    const problem = await this.queryProblem(sql);
    if (problem) return { playlist: null, problem };
    return { playlist: await this._update(id, () => ({ sql })), problem: null };
  }

  async rename(id, name) {
    if (!name.trim()) return;
    await this._update(id, () => ({ name: name.trim() }));
  }

  remove(id) {
    return this._serial(async () => {
      if (!this.get(id)) return;
      await this.store.delete(id);
      this.list = this.list.filter((p) => p.id !== id);
      this._changed(id);
    });
  }

  /** Appends songs by path. Returns how many were added (none to a smart playlist). */
  async addTracks(id, paths) {
    if (!paths.length) return 0;
    return (await this._updateTracks(id, (tracks) => [...tracks, ...paths])) ? paths.length : 0;
  }

  async removeAt(id, index) {
    await this._updateTracks(id, (tracks) => (index in tracks ? tracks.toSpliced(index, 1) : null));
  }

  async move(id, from, to) {
    await this._updateTracks(id, (tracks) => {
      if (from === to || !(from in tracks) || !(to in tracks)) return null;
      return tracks.toSpliced(from, 1).toSpliced(to, 0, tracks[from]);
    });
  }

  /** @param {{ name: string, tracks: string[], sql?: string }} fields */
  _create(fields) {
    return this._serial(async () => {
      const now = Date.now();
      const playlist = { id: newId(), ...fields, created: now, updated: now };
      await this.store.put(playlist);
      this.list.push(playlist);
      this._sort();
      this._changed(playlist.id);
      return playlist;
    });
  }

  /**
   * Changes a playlist: `change` gets it as it is and gives the fields to
   * replace, or null to leave it alone. The playlist itself changes only once
   * the store has it; if that fails, this rejects and nothing has changed.
   * @param {string} id
   * @param {(playlist: StoredPlaylist) => Partial<StoredPlaylist>|null} change
   * @returns {Promise<StoredPlaylist|null>}  the changed playlist, or null if nothing changed
   */
  _update(id, change) {
    return this._serial(async () => {
      const playlist = this.get(id);
      const fields = playlist && change(playlist);
      if (!fields) return null;
      const changed = { ...playlist, ...fields, updated: Date.now() };
      await this.store.put(changed);
      Object.assign(playlist, changed);
      this._sort();
      this._changed(id);
      return playlist;
    });
  }

  /**
   * Changes the list of a playlist of chosen songs (a smart one has none).
   * @param {string} id
   * @param {(tracks: string[]) => string[]|null} change
   */
  _updateTracks(id, change) {
    return this._update(id, (playlist) => {
      const tracks = isSmart(playlist) ? null : change(playlist.tracks);
      return tracks && { tracks };
    });
  }

  _sort() {
    this.list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  }

  /** @param {string} id */
  _changed(id) {
    this.dispatchEvent(new CustomEvent('change', { detail: { id } }));
  }
}
