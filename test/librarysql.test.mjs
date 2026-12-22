// Library SQL, in Node, with the app's own vendored SQLite build.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';

import { LibrarySql, explainSqlError } from '../app/js/librarysql.js';
import { QueryError } from '../app/js/sqldb.js';
import { buildLibrary } from '../app/js/library.js';
import { nodeSqlite } from './helpers/sqlite.mjs';
import { sqlLibraryRecords, track, SQL_LIBRARY_SONGS } from './helpers/sqllibrary.mjs';

let sqlite3;
before(async () => {
  sqlite3 = await nodeSqlite();
});

const THUNDER_ROAD = 'Bruce Springsteen/Born to Run/01.flac';
const DUPLICATE = 'iTunes/Bruce Springsteen/Born in the U.S.A/02 Cover Me.m4a';

/** IndexedDB `kv` stand-in: values are copied in and out, as IndexedDB does. */
function memoryKv(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    async get(key) {
      return structuredClone(map.get(key));
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
  };
}

/** Library SQL over the test library, with its three sources as plain event targets. */
function librarySql({ kv = memoryKv(), loadSqlite = async () => sqlite3 } = {}) {
  const library = Object.assign(new EventTarget(), { current: buildLibrary(sqlLibraryRecords()) });
  const playlists = Object.assign(new EventTarget(), { list: [] });
  const coverKeys = new Set();
  const covers = Object.assign(new EventTarget(), { has: (key) => coverKeys.has(key) });
  const sql = new LibrarySql({ library, playlists, covers, kv, loadSqlite });
  const changed = (source) => source.dispatchEvent(new Event('change'));
  return { sql, kv, library, playlists, coverKeys, covers, changed };
}

const value = async (sql, query) => (await sql.run(query)).rows[0][0];

/** Leaves a mark that a refill would wipe (a refill starts a fresh database). */
async function mark(sql) {
  await sql.run('CREATE TEMP TABLE mark (x)');
}
async function marked(sql) {
  return (await value(sql, "SELECT count(*) FROM temp.sqlite_schema WHERE name = 'mark'")) === 1;
}

test('the tables are filled from the library on the first query, and not again while nothing changes', async () => {
  const { sql } = librarySql();
  assert.deepEqual(sql.schema(), [], 'no SQLite before the first query');
  assert.equal(await value(sql, 'SELECT count(*) FROM tracks'), SQL_LIBRARY_SONGS);
  await mark(sql);
  await sql.run('SELECT 1');
  assert.equal(await marked(sql), true, 'no refill');
  assert.ok(sql.schema().some((o) => o.name === 'tracks'));
});

test('a change to the library, the playlists or the covers refills the tables on the next query', async () => {
  const { sql, library, playlists, coverKeys, covers, changed } = librarySql();
  await mark(sql);

  library.current = buildLibrary(sqlLibraryRecords().slice(0, 2));
  assert.equal(await marked(sql), true, 'without a change event, the tables are left alone');
  changed(library);
  assert.equal(await value(sql, 'SELECT count(*) FROM tracks'), 2);
  assert.equal(await marked(sql), false);

  await mark(sql);
  playlists.list = [{ id: 'p1', name: 'Mix', tracks: [THUNDER_ROAD] }];
  changed(playlists);
  assert.equal(await value(sql, 'SELECT name FROM playlists'), 'Mix');
  assert.equal(await marked(sql), false);

  const albumKey = library.current.sortedAlbums[0].key;
  coverKeys.add(albumKey);
  changed(covers);
  assert.equal(await value(sql, 'SELECT album_key FROM albums WHERE has_cover = 1'), albumKey);
});

test('setup SQL runs after every fill; a new one refills the tables', async () => {
  const { sql, changed, library } = librarySql();
  await mark(sql);
  await sql.setSetup("CREATE VIEW rockers AS SELECT * FROM albums WHERE artist = 'Bruce Springsteen';");
  assert.equal(await value(sql, 'SELECT count(*) FROM rockers'), 3);
  assert.equal(await marked(sql), false);
  assert.ok(sql.schema().some((o) => o.name === 'rockers' && o.type === 'view'));
  changed(library);
  assert.equal(await value(sql, 'SELECT count(*) FROM rockers'), 3, 'and again after the next refill');
});

test('setup SQL that fails is reported, and the tables still work', async () => {
  const { sql } = librarySql();
  await sql.setSetup('INSERT INTO nowhere VALUES (1);');
  assert.equal(await value(sql, 'SELECT count(*) FROM tracks'), SQL_LIBRARY_SONGS);
  assert.ok(sql.setupError instanceof QueryError);
  assert.equal(sql.setupError.message, 'no such table: nowhere');
  await sql.setSetup('');
  await sql.run('SELECT 1');
  assert.equal(sql.setupError, null);
});

test('saved queries and setup SQL are kept, by name, and read back by a new instance', async () => {
  const { sql, kv } = librarySql();
  await sql.saveQuery('rock', 'SELECT 1');
  await sql.saveQuery('Albums', 'SELECT 2');
  await sql.saveQuery('jazz', 'SELECT 3');
  await sql.saveQuery('rock', 'SELECT 4');
  await sql.deleteQuery('jazz');
  await sql.setSetup('-- mine');
  assert.deepEqual(sql.saved, [{ name: 'Albums', sql: 'SELECT 2' }, { name: 'rock', sql: 'SELECT 4' }]);

  const again = librarySql({ kv }).sql;
  await again.init();
  assert.deepEqual(again.saved, sql.saved);
  assert.equal(again.setup, '-- mine');
});

test('saved queries and setup SQL that cannot be saved stay as they were', async () => {
  const { sql, kv } = librarySql();
  await sql.saveQuery('rock', 'SELECT 1');
  await sql.setSetup('-- mine');
  const { put } = kv;
  kv.put = async () => {
    throw new DOMException('full', 'QuotaExceededError');
  };
  await assert.rejects(sql.saveQuery('jazz', 'SELECT 2'), { name: 'QuotaExceededError' });
  await assert.rejects(sql.deleteQuery('rock'), { name: 'QuotaExceededError' });
  await assert.rejects(sql.setSetup('-- other'), { name: 'QuotaExceededError' });
  assert.deepEqual([sql.saved, sql.setup], [[{ name: 'rock', sql: 'SELECT 1' }], '-- mine']);

  kv.put = put;
  await Promise.all([sql.saveQuery('jazz', 'SELECT 2'), sql.saveQuery('blues', 'SELECT 3')]);
  assert.deepEqual(sql.saved.map((q) => q.name), ['blues', 'jazz', 'rock']);
  assert.deepEqual(kv.map.get('savedQueries'), sql.saved);
});

test('unreadable saved queries or setup SQL are left out', async () => {
  const { sql } = librarySql({ kv: memoryKv({ savedQueries: [{ name: 'ok', sql: 'SELECT 1' }, null, { name: 2, sql: 'x' }], sqlSetup: 42 }) });
  await sql.init();
  assert.deepEqual(sql.saved, [{ name: 'ok', sql: 'SELECT 1' }]);
  assert.equal(sql.setup, '');

  const broken = librarySql({ kv: { get: async () => { throw new Error('closed'); }, put: async () => {} } }).sql;
  await broken.init();
  assert.deepEqual(broken.saved, []);
});

test('a result with a path column is songs: each once, a duplicate copy too, and a count of paths not in the library', async () => {
  const { sql, library } = librarySql();
  const result = await sql.run(`
    SELECT column1 AS path, 'x' AS album_key FROM (VALUES ('${THUNDER_ROAD}'), ('${THUNDER_ROAD}'), ('${DUPLICATE}'), ('Nowhere/gone.flac'))`);
  assert.equal(result.kind, 'songs', 'path wins over album_key');
  assert.equal(result.rows.length, 4, 'the rows are all there for the table view');
  const { tracks } = library.current;
  assert.ok(tracks.get(DUPLICATE)._dup, 'the library leaves this copy out of its lenses');
  // A duplicate copy is still in the library and plays, as it does in a playlist of chosen songs.
  assert.deepEqual(result.tracks, [tracks.get(THUNDER_ROAD), tracks.get(DUPLICATE)], "the library's own tracks");
  assert.equal(result.missing, 1);
  assert.ok(result.ms >= 0);
});

test('an error is told as its QueryError message, or as SQLite not starting', () => {
  assert.equal(explainSqlError(new QueryError('no such table: nowhere')), 'no such table: nowhere');
  assert.equal(explainSqlError(new Error('fetch failed')), 'SQLite could not be started: fetch failed');
  assert.equal(explainSqlError('offline'), 'SQLite could not be started: offline');
});

test('a result with album_key is albums; unknown keys are left out', async () => {
  const { sql, library } = librarySql();
  const result = await sql.run(`
    SELECT album_key FROM albums WHERE title = 'Born to Run'
    UNION ALL SELECT album_key FROM albums WHERE title = 'Born to Run'
    UNION ALL SELECT 'no such album'`);
  assert.equal(result.kind, 'albums');
  assert.deepEqual(result.albums.map((a) => a.title), ['Born to Run']);
  assert.equal(result.albums[0], library.current.albums.get(result.rows[0][0]));
});

test('any other result is a table, and a statement without result columns is none', async () => {
  const { sql } = librarySql();
  const table = await sql.run('SELECT count(*) AS songs FROM tracks');
  assert.equal(table.kind, 'table');
  assert.deepEqual(table.columns, ['songs']);
  assert.deepEqual((await sql.run('CREATE TEMP TABLE t (x)')).kind, 'none');
  await assert.rejects(sql.run('SELECT nope'), QueryError);
});

test('SQLite that fails to start fails that query; the next one tries again', async () => {
  let attempts = 0;
  const { sql } = librarySql({
    loadSqlite: async () => {
      if (++attempts === 1) throw new Error('offline');
      return sqlite3;
    },
  });
  await assert.rejects(sql.run('SELECT 1'), (err) => !(err instanceof QueryError) && err.message === 'offline');
  assert.deepEqual(sql.schema(), []);
  assert.equal(await value(sql, 'SELECT count(*) FROM tracks'), SQL_LIBRARY_SONGS);
  assert.equal(attempts, 2);
});

test("a smart playlist's songs are its query's songs, in its order, and follow the library", async () => {
  const { sql, library, changed } = librarySql();
  const springsteen = "SELECT path FROM songs WHERE artist_key = 'bruce springsteen' ORDER BY released DESC, track_no";
  const songs = await sql.playlistSongs(springsteen);
  assert.deepEqual(songs.tracks.map((t) => t.title), ['Devils & Dust', 'Dancing in the Dark', 'Born in the U.S.A.', 'Cover Me', 'Thunder Road', 'Tenth Avenue Freeze-Out']);
  assert.ok(songs.tracks.every((t) => t === library.current.tracks.get(t.path)), "the library's own tracks");
  assert.deepEqual([songs.missing, songs.truncated], [0, false]);

  // A new matching song (a rescan) is in the next answer.
  library.current = buildLibrary([
    ...sqlLibraryRecords(),
    track('Bruce Springsteen/Nebraska/01.flac', { ARTIST: 'Bruce Springsteen', ALBUM: 'Nebraska', DATE: 2010, TITLE: 'Nebraska', TRACKNUMBER: 1 }),
  ]);
  changed(library);
  assert.equal((await sql.playlistSongs(springsteen)).tracks[0].title, 'Nebraska');
});

test('a smart playlist whose query is not a list of songs is an error, but no matching songs is an empty list', async () => {
  const { sql } = librarySql();
  await assert.rejects(
    sql.playlistSongs('SELECT album_key, title FROM albums'),
    (err) => err instanceof QueryError && err.message === "A smart playlist's query must return a path column; this one returns the columns album_key, title.",
  );
  await assert.rejects(
    sql.playlistSongs('-- nothing but a comment'),
    (err) => err instanceof QueryError && /must return a path column; this one returns no columns\.$/.test(err.message),
  );
  await assert.rejects(sql.playlistSongs('SELECT path FROM nowhere'), (err) => err instanceof QueryError && err.message === 'no such table: nowhere');
  assert.deepEqual((await sql.playlistSongs("SELECT path FROM tracks WHERE title = 'no such song'")).tracks, []);
});

test("a smart playlist's query may only read, so it answers the same every time and changes nothing", async () => {
  const { sql } = librarySql();
  const readOnly = (err) => err instanceof QueryError && err.message === 'This query may only read the tables. Make views and other changes in setup SQL.';
  const makesView = 'CREATE TEMP VIEW mine AS SELECT path FROM tracks; SELECT path FROM mine';
  await assert.rejects(sql.playlistSongs(makesView), readOnly);
  await assert.rejects(sql.playlistSongs(makesView), readOnly, 'the same answer the second time');
  await assert.rejects(sql.playlistSongs('DELETE FROM tracks; SELECT path FROM tracks'), readOnly);
  assert.equal(await value(sql, 'SELECT count(*) FROM tracks'), SQL_LIBRARY_SONGS, 'nothing was deleted');
  const reads = "WITH mine AS (SELECT path, title FROM tracks) SELECT path FROM mine WHERE title = 'Titles'";
  assert.equal((await sql.playlistSongs(reads)).tracks[0].title, 'Titles');
  await sql.run(makesView);
  assert.equal(await value(sql, "SELECT count(*) FROM temp.sqlite_schema WHERE name = 'mine'"), 1, 'the Query page may still write');
});

test("a smart playlist can use other playlists' songs, but has none of its own in the tables", async () => {
  const { sql, playlists, changed } = librarySql();
  const query = "SELECT path FROM playlist_tracks JOIN playlists p ON p.id = playlist_id WHERE p.name = 'Mix' ORDER BY position";
  playlists.list = [
    { id: 'p1', name: 'Mix', tracks: ['Vangelis/Chariots of Fire/01.flac', THUNDER_ROAD] },
    { id: 's1', name: 'Mix again', tracks: [], sql: query },
  ];
  changed(playlists);
  assert.deepEqual((await sql.playlistSongs(query)).tracks.map((t) => t.title), ['Titles', 'Thunder Road']);
  assert.equal(await value(sql, "SELECT count(*) FROM playlist_tracks WHERE playlist_id = 's1'"), 0);
  assert.equal(await value(sql, "SELECT sql FROM playlists WHERE id = 's1'"), query);
});
