// Property tests of the library builder (library.js) and of the SQL rows made
// from it (sqlrows.js): rules that must hold for any music folder, checked
// against generated ones (test/helpers/arbitrary.mjs). How to run them with
// more inputs or a given seed: test/helpers/fc.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildLibrary, keyOf, searchForm, searchLibrary, toRecord } from '../app/js/library.js';
import { COLUMNS, libraryRows } from '../app/js/sqlrows.js';
import { recordsArb } from './helpers/arbitrary.mjs';
import fc, { text } from './helpers/fc.mjs';

/** Builds from a copy, so the generated records stay as they were for fast-check's report. */
const build = (records) => buildLibrary(structuredClone(records));

/** Checks `rule(lib, records)` for libraries built from generated music folders. */
const forEveryLibrary = (rule) => fc.assert(fc.property(recordsArb, (records) => rule(build(records), records)));

/** Everything the app shows of a library, as plain data, so two libraries can be compared. */
function summary(lib) {
  const keys = (list) => list.map((x) => x.key);
  const paths = (list) => list.map((t) => t.path);
  return {
    songCount: lib.songCount,
    duplicates: lib.duplicates,
    albums: lib.sortedAlbums.map((a) => ({
      key: a.key, title: a.title, artist: a.artist, year: a.year, editionYear: a.editionYear,
      originalYear: a.originalYear, genres: a.genres, duration: a.duration, added: a.added,
      discCount: a.discCount, tracks: paths(a.tracks),
    })),
    artists: lib.sortedArtists.map((a) => ({ key: a.key, name: a.name, albums: keys(a.albums), appearsOn: keys(a.appearsOn), tracks: paths(a.tracks) })),
    genres: lib.sortedGenres.map((g) => ({ key: g.key, name: g.name, albums: keys(g.albums), tracks: paths(g.tracks) })),
    songs: lib.sortedTracks.map((t) => t.path),
    tracks: [...lib.tracks.values()]
      .map((t) => ({
        path: t.path, title: t.title, artist: t.artist, album: t.album, albumArtist: t.albumArtist,
        year: t.year, originalYear: t.originalYear, genres: t.genres,
        _aa: t._aa, _albumKey: t._albumKey, _disc: t._disc, _dup: t._dup,
      }))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
}

// ------------------------------------------------------------- rebuilding

test('rebuilding a built library changes nothing', () => {
  // LibraryState rebuilds from the tracks of the library it has (after learning a
  // duration, say), so building must be a fixed point: tags adopted from folder
  // neighbours must not pile up, and derived fields must not leak into the result.
  forEveryLibrary((lib) => {
    const first = summary(lib);
    assert.deepEqual(summary(buildLibrary([...lib.tracks.values()])), first);
  });
});

test('what is stored for a track is what its file said, whatever was adopted', () => {
  forEveryLibrary((lib, records) => {
    for (const record of records) assert.deepEqual(toRecord(lib.tracks.get(record.path)), record);
  });
});

test('a library loaded from the store is the library that was saved', () => {
  forEveryLibrary((lib) => {
    const stored = [...lib.tracks.values()].map((t) => structuredClone(toRecord(t)));
    assert.deepEqual(summary(buildLibrary(stored)), summary(lib));
  });
});

test('the order the records come in does not matter', () => {
  // A scan hands over tracks in the order they happened to be read; the store
  // in path order. Both must show the same library, spellings included.
  const twoOrders = recordsArb.chain((records) =>
    fc.shuffledSubarray(records, { minLength: records.length }).map((shuffled) => [records, shuffled]));
  fc.assert(fc.property(twoOrders, ([records, shuffled]) => {
    assert.deepEqual(summary(build(shuffled)), summary(build(records)));
  }));
});

// ------------------------------------------------------------- accounting

test('every song is in exactly one album, and the counts add up', () => {
  forEveryLibrary((lib, records) => {
    const where = new Map();
    for (const album of lib.sortedAlbums) {
      assert.ok(album.tracks.length > 0, `album ${album.key} has tracks`);
      for (const t of album.tracks) {
        assert.ok(!where.has(t.path), `${t.path} is in one album only`);
        where.set(t.path, album.key);
        assert.equal(t._albumKey, album.key);
        assert.equal(t._dup, false, 'duplicate copies are left out of albums');
      }
    }
    for (const t of lib.tracks.values()) assert.equal(where.has(t.path), !t._dup, `${t.path} is in an album unless a duplicate`);
    assert.equal(lib.tracks.size, records.length, 'every file is known');
    assert.equal(lib.songCount, where.size);
    assert.equal(lib.songCount + lib.duplicates, lib.tracks.size);
    assert.equal(lib.sortedTracks.length, lib.songCount);
    assert.equal(lib.sortedAlbums.length, lib.albums.size);
  });
});

test('an album has its tracks in disc and track order, each slot once, and its figures add up', () => {
  forEveryLibrary((lib) => {
    for (const album of lib.sortedAlbums) {
      const slots = new Set();
      for (const [i, t] of album.tracks.entries()) {
        const slot = `${t.discNo ?? 1}/${t.trackNo ?? '-'}/${keyOf(t.title)}`;
        assert.ok(!slots.has(slot), `${album.key}: slot ${slot} once`);
        slots.add(slot);
        const next = album.tracks[i + 1];
        if (next) {
          assert.ok(t._disc < next._disc || (t._disc === next._disc && (t.trackNo ?? 9999) <= (next.trackNo ?? 9999)), `${album.key}: ${t.path} before ${next.path}`);
        }
      }
      assert.equal(album.discCount, new Set(album.tracks.map((t) => t._disc)).size);
      assert.equal(album.duration, album.tracks.reduce((sum, t) => sum + (t.duration ?? 0), 0));
      assert.equal(album.added, Math.max(0, ...album.tracks.map((t) => t.mtime)));
      assert.equal(album.year, album.originalYear ?? album.editionYear);
      for (const t of album.tracks) {
        for (const g of t.genres) assert.ok(album.genres.some((name) => keyOf(name) === keyOf(g)), `${album.key} has genre ${g}`);
      }
    }
  });
});

test('artists and genres point at the albums and tracks that name them', () => {
  forEveryLibrary((lib) => {
    for (const album of lib.sortedAlbums) {
      const artist = lib.artists.get(album.artistKey);
      assert.ok(artist.albums.includes(album), `${album.key} is among its artist's albums`);
      for (const t of album.tracks) {
        assert.ok(artist.tracks.includes(t), `${t.path} is among its album artist's tracks`);
        const performer = lib.artists.get(keyOf(t.artist));
        assert.ok(performer.tracks.includes(t), `${t.path} is among its own artist's tracks`);
        if (performer !== artist) assert.ok(performer.appearsOn.includes(album), `${t.artist} appears on ${album.key}`);
        for (const g of t.genres) assert.ok(lib.genres.get(keyOf(g)).tracks.includes(t), `${t.path} is in genre ${g}`);
      }
    }
    for (const artist of lib.sortedArtists) assert.ok(artist.albums.length > 0, 'the Artists lens lists album artists only');
    for (const genre of lib.genres.values()) {
      for (const t of genre.tracks) assert.ok(t.genres.some((g) => keyOf(g) === genre.key), `${t.path} has genre ${genre.key}`);
    }
  });
});

test('the SQL tables have one row per song and every key points at an existing row', () => {
  // Covers not known yet (null), or known for some albums and not others:
  // fc.func makes a function that gives the same answer for the same key.
  const coversArb = fc.option(fc.func(fc.boolean()), { nil: null });
  fc.assert(fc.property(recordsArb, coversArb, (records, hasCover) => {
    const lib = build(records);
    const rows = libraryRows(lib, { hasCover });
    for (const [table, list] of Object.entries(rows)) {
      for (const row of list) assert.equal(row.length, COLUMNS[table].length, `${table} row has every column`);
    }
    const column = (table, name) => rows[table].map((row) => row[COLUMNS[table].indexOf(name)]);
    const keySet = (table, name) => {
      const values = column(table, name);
      assert.equal(new Set(values).size, values.length, `${table}.${name} is unique`);
      return new Set(values);
    };
    const paths = keySet('tracks', 'path');
    const albums = keySet('albums', 'album_key');
    const artists = keySet('artists', 'artist_key');
    const genres = keySet('genres', 'genre_key');
    assert.equal(paths.size, lib.songCount);

    const pointsAt = (table, name, keys) => {
      for (const value of column(table, name)) assert.ok(keys.has(value), `${table}.${name} ${JSON.stringify(value)} exists`);
    };
    pointsAt('tracks', 'album_key', albums);
    pointsAt('tracks', 'artist_key', artists);
    pointsAt('albums', 'artist_key', artists);
    pointsAt('track_genres', 'path', paths);
    pointsAt('track_genres', 'genre_key', genres);
    pointsAt('album_genres', 'album_key', albums);
    pointsAt('album_genres', 'genre_key', genres);
    pointsAt('genre_family', 'genre_key', genres);

    const trackCounts = new Map();
    for (const key of column('tracks', 'album_key')) trackCounts.set(key, (trackCounts.get(key) ?? 0) + 1);
    const field = (row, name) => row[COLUMNS.albums.indexOf(name)];
    for (const row of rows.albums) {
      const key = field(row, 'album_key');
      assert.equal(field(row, 'track_count'), trackCounts.get(key), 'albums.track_count counts its tracks');
      assert.equal(field(row, 'has_cover'), hasCover ? Number(hasCover(key)) : null, 'albums.has_cover: 1, 0, or null when not known');
    }
  }));
});

// ------------------------------------------------------ identity and search

/**
 * `s` with its whitespace changed and its ASCII letters in random case. Only
 * ASCII: keyOf lower-cases, it does not fold case fully ("ı" and "I", "ß" and
 * "SS" stay apart), and its keys are in URLs and SQL, so that stays as it is.
 */
const respelled = text().chain((s) =>
  fc.tuple(
    fc.array(fc.boolean(), { minLength: s.length, maxLength: s.length }),
    fc.constantFrom(' ', '  ', '\t', ' '),
    fc.constantFrom('', ' ', '\n'),
  ).map(([upper, space, edge]) => {
    const cased = [...s].map((ch, i) => (/[a-z]/i.test(ch) ? (upper[i] ? ch.toUpperCase() : ch.toLowerCase()) : ch)).join('');
    return [s, edge + cased.replace(/\s+/g, space) + edge];
  }));

test('keyOf: spelling with other case or spacing gives the same key', () => {
  fc.assert(fc.property(respelled, ([s, other]) => {
    assert.equal(keyOf(other), keyOf(s));
  }));
});

test('keyOf: canonically equivalent text (é as one character or e + accent) gives the same key', () => {
  // Files copied from a Mac often have decomposed (NFD) names.
  fc.assert(fc.property(text(), (s) => {
    assert.equal(keyOf(s.normalize('NFD')), keyOf(s));
  }));
});

test('keyOf and searchForm change nothing more the second time', () => {
  fc.assert(fc.property(text(), (s) => {
    assert.equal(keyOf(keyOf(s)), keyOf(s));
    assert.equal(searchForm(searchForm(s)), searchForm(s));
  }));
});

test('searchForm is words of letters and digits separated by single spaces', () => {
  fc.assert(fc.property(text(), (s) => {
    assert.match(searchForm(s), /^(?:[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*)?$/u);
  }));
});

test('searchForm: any piece cut out of a text matches the text', () => {
  // What search relies on: a query typed letter by letter, or copied from part
  // of a title, may start or end anywhere: in a word, in punctuation, between
  // a letter and its accent.
  fc.assert(fc.property(text({ minLength: 1 }), fc.nat(), fc.nat(), (s, a, b) => {
    [a, b] = [a % s.length, b % s.length];
    const piece = s.slice(Math.min(a, b), Math.max(a, b) + 1);
    const hay = searchForm(s);
    for (const term of searchForm(piece).split(' ').filter(Boolean)) {
      assert.ok(hay.includes(term), `${JSON.stringify(term)} is in ${JSON.stringify(hay)}`);
    }
  }));
});

test('a search for any part of a song\'s title, artist or album finds the song', () => {
  const nonEmpty = recordsArb.filter((records) => records.length > 0);
  const field = fc.constantFrom('title', 'artist', 'album');
  fc.assert(fc.property(nonEmpty, fc.nat(), field, fc.nat(40), fc.integer({ min: 1, max: 40 }), (records, which, field, from, length) => {
    const lib = build(records);
    const songs = lib.sortedTracks;
    const song = songs[which % songs.length];
    const value = song[field];
    const at = from % value.length;
    const query = value.slice(at, at + length);
    fc.pre(searchForm(query) !== ''); // punctuation only: nothing to search for
    const found = searchLibrary(lib, query, { limit: Infinity });
    assert.ok(found.tracks.includes(song), `searching ${JSON.stringify(query)} finds ${JSON.stringify(value)}`);
  }));
});
