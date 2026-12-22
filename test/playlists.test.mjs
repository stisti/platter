// Playlists, in Node: records through a memory store, songs from Library
// state, and smart playlists through the real Library SQL and SQLite.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';

import { Playlists, isSmart } from '../app/js/playlists.js';
import { LibraryState } from '../app/js/librarystate.js';
import { LibrarySql } from '../app/js/librarysql.js';
import { nodeSqlite } from './helpers/sqlite.mjs';
import { sqlLibraryRecords } from './helpers/sqllibrary.mjs';
import { memoryTrackStore } from './helpers/trackstore.mjs';
import { memoryPlaylistStore } from './helpers/playliststore.mjs';

let sqlite3;
before(async () => {
  sqlite3 = await nodeSqlite();
});

const THUNDER_ROAD = 'Bruce Springsteen/Born to Run/01.flac';
const TENTH_AVENUE = 'Bruce Springsteen/Born to Run/02.flac';
const COVER_ME = 'Bruce Springsteen/Born in the U.S.A/02.flac';
/** Cover Me again, as AAC: a duplicate copy the library leaves out of its lenses. */
const DUPLICATE = 'iTunes/Bruce Springsteen/Born in the U.S.A/02 Cover Me.m4a';
const GONE = 'Nowhere/gone.flac';

const SPRINGSTEEN_70S = "SELECT path FROM songs WHERE artist_key = 'bruce springsteen' AND released < 1980 ORDER BY track_no DESC";

/**
 * Playlists as main.js wires them: Library SQL is made with the playlists, and
 * the playlists run smart queries through it.
 */
async function playlistsApp({ saved = [], loadSqlite = async () => sqlite3 } = {}) {
  const library = new LibraryState({ store: memoryTrackStore(sqlLibraryRecords()) });
  await library.load();
  const store = memoryPlaylistStore(saved);
  /** @type {LibrarySql} */
  let sql = null;
  const playlists = new Playlists({ store, library, songsOfQuery: (query) => sql.playlistSongs(query) });
  const covers = Object.assign(new EventTarget(), { has: () => false });
  const kv = { get: async () => undefined, put: async () => {} };
  sql = new LibrarySql({ library, playlists, covers, kv, loadSqlite });
  await playlists.init();
  const changes = [];
  playlists.addEventListener('change', (event) => changes.push(event.detail.id));
  return { playlists, store, library, sql, changes };
}

const titles = (songs) => songs.tracks.map((t) => t.title);

test('a playlist of chosen songs plays those in the library, in its order, a song added twice twice, and counts the rest', async () => {
  const { playlists, library } = await playlistsApp();
  const mix = await playlists.create('Mix', [TENTH_AVENUE, GONE, THUNDER_ROAD, TENTH_AVENUE, DUPLICATE]);
  const songs = await playlists.songs(mix.id);
  assert.deepEqual(titles(songs), ['Tenth Avenue Freeze-Out', 'Thunder Road', 'Tenth Avenue Freeze-Out', 'Cover Me']);
  assert.equal(songs.tracks[3], library.current.tracks.get(DUPLICATE), 'a duplicate copy plays');
  assert.deepEqual([songs.missing, songs.truncated, songs.problem], [1, false, null]);
});

test("a playlist of chosen songs' entries are every song, by position, with null for those not in the library", async () => {
  const { playlists, library } = await playlistsApp();
  const mix = await playlists.create('Mix', [GONE, THUNDER_ROAD]);
  assert.deepEqual(playlists.entries(mix.id), [
    { path: GONE, position: 0, track: null },
    { path: THUNDER_ROAD, position: 1, track: library.current.tracks.get(THUNDER_ROAD) },
  ]);
  const { playlist: smart } = await playlists.createSmart('Seventies', SPRINGSTEEN_70S);
  assert.deepEqual(playlists.entries(smart.id), [], 'a smart playlist has no entries');
  assert.deepEqual(playlists.entries('no such id'), []);
});

test("a playlist's songs follow the library", async () => {
  const { playlists, library } = await playlistsApp();
  const mix = await playlists.create('Mix', [THUNDER_ROAD, TENTH_AVENUE]);
  const { playlist: smart } = await playlists.createSmart('Seventies', SPRINGSTEEN_70S);
  assert.deepEqual(titles(await playlists.songs(smart.id)), ['Tenth Avenue Freeze-Out', 'Thunder Road']);

  await library.store.deleteMany([TENTH_AVENUE]); // a rescan found it gone
  await library.load();
  const chosen = await playlists.songs(mix.id);
  assert.deepEqual([titles(chosen), chosen.missing], [['Thunder Road'], 1], 'kept in the list, but not found');
  const found = await playlists.songs(smart.id);
  assert.deepEqual([titles(found), found.missing], [['Thunder Road'], 0], 'no longer matches the query');
});

test("a smart playlist plays its query's songs, in the query's order, each once, a duplicate copy too", async () => {
  const { playlists, library } = await playlistsApp();
  const mix = await playlists.create('Mix', [DUPLICATE, THUNDER_ROAD, DUPLICATE, GONE]);
  // A query can read the playlists of chosen songs.
  const { playlist } = await playlists.createSmart(
    'Mix, by title',
    `SELECT path FROM playlist_tracks LEFT JOIN tracks USING (path) WHERE playlist_id = '${mix.id}' ORDER BY title`,
  );
  const songs = await playlists.songs(playlist.id);
  assert.deepEqual(songs.tracks, [library.current.tracks.get(DUPLICATE), library.current.tracks.get(THUNDER_ROAD)]);
  assert.deepEqual([songs.missing, songs.truncated, songs.problem], [1, false, null]);
});

test('a smart playlist whose query cannot run has no songs and says why; it never rejects', async () => {
  const { playlists, sql, store } = await playlistsApp();
  const { playlist } = await playlists.createSmart('Seventies', SPRINGSTEEN_70S);
  await sql.setSetup('CREATE VIEW mine AS SELECT path FROM tracks');
  await playlists.setSql(playlist.id, 'SELECT path FROM mine');
  await sql.setSetup('');
  assert.deepEqual(await playlists.songs(playlist.id), { tracks: [], missing: 0, truncated: false, problem: 'no such table: mine' });

  // SQLite could not be started (say, offline before it was ever loaded).
  const offline = await playlistsApp({ saved: [...store.playlists.values()], loadSqlite: async () => { throw new Error('fetch failed'); } });
  const songs = await offline.playlists.songs(playlist.id);
  assert.deepEqual([songs.tracks, songs.problem], [[], 'SQLite could not be started: fetch failed']);
  const mix = await offline.playlists.create('Mix', [THUNDER_ROAD]);
  assert.deepEqual(titles(await offline.playlists.songs(mix.id)), ['Thunder Road'], 'a playlist of chosen songs needs no SQLite');
});

test('an unknown playlist has no songs and no problem', async () => {
  const { playlists } = await playlistsApp();
  assert.deepEqual(await playlists.songs('no such id'), { tracks: [], missing: 0, truncated: false, problem: null });
});

test('only a query that reads and gives a list of songs can be a smart playlist', async () => {
  const { playlists, store } = await playlistsApp();
  assert.equal(await playlists.queryProblem(SPRINGSTEEN_70S), null);
  const notSongs = "A smart playlist's query must return a path column; this one returns the columns title.";
  assert.equal(await playlists.queryProblem('SELECT title FROM albums'), notSongs);
  assert.match(await playlists.queryProblem('DELETE FROM tracks; SELECT path FROM tracks'), /may only read/);

  assert.deepEqual(await playlists.createSmart('Albums', 'SELECT title FROM albums'), { playlist: null, problem: notSongs });
  assert.deepEqual([playlists.list, store.playlists.size], [[], 0], 'nothing was made');

  const { playlist } = await playlists.createSmart('Seventies', SPRINGSTEEN_70S);
  assert.deepEqual(await playlists.setSql(playlist.id, 'SELECT title FROM albums'), { playlist: null, problem: notSongs });
  assert.equal(store.playlists.get(playlist.id).sql, SPRINGSTEEN_70S, 'the query was not changed');
  const changed = await playlists.setSql(playlist.id, 'SELECT path FROM tracks');
  assert.deepEqual([changed.problem, store.playlists.get(playlist.id).sql], [null, 'SELECT path FROM tracks']);
});

test('songs can be added to, moved in and removed from a playlist of chosen songs, never a smart one', async () => {
  const { playlists, store } = await playlistsApp();
  const mix = await playlists.create('Mix', [THUNDER_ROAD]);
  const { playlist: smart } = await playlists.createSmart('Seventies', SPRINGSTEEN_70S);
  assert.deepEqual(playlists.addable, [mix]);
  assert.ok(isSmart(smart) && !isSmart(mix));

  assert.equal(await playlists.addTracks(smart.id, [COVER_ME]), 0);
  assert.equal(await playlists.addTracks(mix.id, [COVER_ME, TENTH_AVENUE]), 2);
  await playlists.move(mix.id, 2, 0);
  await playlists.removeAt(mix.id, 1);
  assert.deepEqual(store.playlists.get(mix.id).tracks, [TENTH_AVENUE, COVER_ME]);
  assert.deepEqual(store.playlists.get(smart.id).tracks, []);
  assert.deepEqual(await playlists.setSql(mix.id, SPRINGSTEEN_70S), { playlist: null, problem: null }, 'a list of chosen songs gets no query');
  assert.equal(isSmart(store.playlists.get(mix.id)), false);
});

test('every change is saved and announced; the saved playlists come back sorted by name', async () => {
  const { playlists, store, changes } = await playlistsApp();
  const b = await playlists.create('beta');
  const { playlist: a } = await playlists.createSmart('Alpha', SPRINGSTEEN_70S);
  await playlists.rename(b.id, '  Gamma ');
  assert.deepEqual(playlists.list.map((p) => p.name), ['Alpha', 'Gamma']);
  await playlists.rename(b.id, '   ');
  assert.equal(store.playlists.get(b.id).name, 'Gamma', 'a blank name is no rename');

  const again = await playlistsApp({ saved: [...store.playlists.values()].reverse() });
  assert.deepEqual(again.playlists.list.map((p) => p.name), ['Alpha', 'Gamma']);
  assert.equal(again.playlists.get(a.id).sql, SPRINGSTEEN_70S);

  await playlists.remove(a.id);
  assert.deepEqual([...store.playlists.keys()], [b.id]);
  assert.deepEqual(changes, [b.id, a.id, b.id, a.id]);
});

test('a change that cannot be saved rejects, changes nothing and is not announced', async () => {
  const { playlists, store, changes } = await playlistsApp();
  const mix = await playlists.create('Mix', [THUNDER_ROAD, COVER_ME]);
  const { playlist: smart } = await playlists.createSmart('Seventies', SPRINGSTEEN_70S);
  const before = structuredClone(playlists.list);
  changes.length = 0;

  const working = { put: store.put, delete: store.delete };
  store.put = store.delete = async () => {
    throw new DOMException('full', 'QuotaExceededError');
  };
  const refused = {
    create: () => playlists.create('New'),
    createSmart: () => playlists.createSmart('New', SPRINGSTEEN_70S),
    addTracks: () => playlists.addTracks(mix.id, [TENTH_AVENUE]),
    removeAt: () => playlists.removeAt(mix.id, 0),
    move: () => playlists.move(mix.id, 0, 1),
    rename: () => playlists.rename(mix.id, 'Zzz'),
    setSql: () => playlists.setSql(smart.id, 'SELECT path FROM tracks'),
    remove: () => playlists.remove(mix.id),
  };
  for (const [name, change] of Object.entries(refused)) {
    await assert.rejects(change, { name: 'QuotaExceededError' }, name);
    assert.deepEqual(playlists.list, before, name);
  }
  assert.deepEqual(changes, []);

  Object.assign(store, working);
  await playlists.addTracks(mix.id, [TENTH_AVENUE]);
  assert.deepEqual(store.playlists.get(mix.id).tracks, [THUNDER_ROAD, COVER_ME, TENTH_AVENUE], 'later changes work again');
});

test('changes made while an earlier one is being saved build on it', async () => {
  const { playlists, store } = await playlistsApp();
  const mix = await playlists.create('Mix', [THUNDER_ROAD]);
  await Promise.all([
    playlists.addTracks(mix.id, [COVER_ME]),
    playlists.rename(mix.id, 'Mixed'),
    playlists.addTracks(mix.id, [TENTH_AVENUE]),
    playlists.move(mix.id, 2, 0),
  ]);
  assert.deepEqual(playlists.get(mix.id).tracks, [TENTH_AVENUE, THUNDER_ROAD, COVER_ME]);
  assert.deepEqual(store.playlists.get(mix.id), playlists.get(mix.id));
  assert.equal(mix.name, 'Mixed');
});

test('playlists that cannot be read are none', async () => {
  const playlists = new Playlists({
    store: { getAll: async () => { throw new Error('closed'); }, put: async () => {}, delete: async () => {} },
    library: { current: null },
    songsOfQuery: async () => { throw new Error('unused'); },
  });
  await playlists.init();
  assert.deepEqual(playlists.list, []);
});
