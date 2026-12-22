// Property tests of reading tracks: the tag parsers (flac.js, id3.js, mp4.js)
// read back whatever the test builders (helpers/media.mjs) wrote, and
// tags.js makes a usable record of any tags and any path. How to run them
// with more inputs or a given seed: test/helpers/fc.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BlobReader } from '../app/js/bytes.js';
import { parseFlac } from '../app/js/flac.js';
import { parseMp3 } from '../app/js/id3.js';
import { parseMp4 } from '../app/js/mp4.js';
import { baseOf, dirOf, guessFromPath, makeTrack, splitGenres } from '../app/js/tags.js';
import fc, { text } from './helpers/fc.mjs';
import { buildFlac, buildId3v2, buildM4a, concat, mpegFrame } from './helpers/media.mjs';

const reader = (bytes) => new BlobReader(new Blob([bytes]));

/** Tag values: any text without NUL (ID3 and MP4 use it to separate or pad values). */
const valueArb = fc.oneof(text({ minLength: 1, maxLength: 20 }), fc.string({ unit: 'binary', minLength: 1, maxLength: 20 }))
  .filter((v) => !v.includes('\u0000') && v.trim() !== '');

/** An image: some bytes and a type. */
const pictureArb = fc.record({
  data: fc.uint8Array({ minLength: 1, maxLength: 300 }),
  mime: fc.constantFrom('image/jpeg', 'image/png'),
});

/** The parsed picture points at exactly the image's bytes in the file. */
function assertPicture(bytes, parsed, picture) {
  if (!picture) return assert.equal(parsed, null);
  assert.deepEqual(bytes.subarray(parsed.offset, parsed.offset + parsed.length), picture.data);
  assert.equal(parsed.mime, picture.mime);
}

// ------------------------------------------------------------ round trips

test('FLAC: every Vorbis comment reads back as written, keys in upper case, values in order', async () => {
  const keyArb = fc.stringMatching(/^[A-Za-z][A-Za-z _]{0,8}$/);
  const commentsArb = fc.array(fc.tuple(keyArb, fc.array(valueArb, { minLength: 1, maxLength: 3 })), { maxLength: 6 });
  await fc.assert(fc.asyncProperty(commentsArb, fc.option(pictureArb, { nil: null }), async (comments, picture) => {
    const tags = Object.fromEntries(comments);
    const bytes = buildFlac({ tags, pictures: picture ? [{ ...picture, type: 3 }] : [] });
    const expected = {};
    for (const [key, values] of Object.entries(tags)) (expected[key.toUpperCase()] ??= []).push(...values.map((v) => v.trim()));
    const meta = await parseFlac(reader(bytes));
    assert.deepEqual(meta.tags, expected);
    assertPicture(bytes, meta.picture, picture);
  }));
});

test('MP3: ID3v2 text frames read back as written, in every version and text encoding', async () => {
  const FRAMES = { TIT2: 'TITLE', TPE1: 'ARTIST', TPE2: 'ALBUMARTIST', TALB: 'ALBUM' };
  // Latin-1 frames can only hold Latin-1, and are decoded as windows-1252 (as
  // taggers write them), where 0x80-0x9F are other characters.
  const latin1 = fc.string({ unit: fc.oneof(fc.integer({ min: 0x20, max: 0x7e }), fc.integer({ min: 0xa0, max: 0xff })).map((c) => String.fromCharCode(c)), minLength: 1, maxLength: 20 })
    .filter((v) => v.trim() !== '');
  const frameArb = fc.oneof(
    fc.record({ encoding: fc.constant(0), text: latin1 }),
    fc.record({ encoding: fc.constant(1), text: valueArb }),
    fc.record({ encoding: fc.constant(3), text: valueArb }),
  );
  const tagArb = fc.record({
    version: fc.constantFrom(3, 4),
    frames: fc.dictionary(fc.constantFrom(...Object.keys(FRAMES)), frameArb, { maxKeys: 4 }),
    picture: fc.option(pictureArb, { nil: null }),
    unsync: fc.boolean(),
  }).map((t) => ({ ...t, unsync: t.unsync && t.version === 3 }));
  await fc.assert(fc.asyncProperty(tagArb, async ({ version, frames, picture, unsync }) => {
    const tag = buildId3v2({ version, unsync, frames: Object.entries(frames).map(([id, f]) => ({ id, ...f })), picture: picture && { ...picture, type: 3 } });
    const bytes = concat([tag, mpegFrame(), new Uint8Array(1000)]);
    const meta = await parseMp3(reader(bytes));
    const expected = Object.fromEntries(Object.entries(frames).map(([id, f]) => [FRAMES[id], [f.text.trim()]]));
    assert.deepEqual(meta.tags, expected);
    // The picture of an unsynchronised tag is not in the file as it is, so none is reported.
    assertPicture(bytes, meta.picture, unsync ? null : picture);
  }));
});

test('M4A: iTunes items read back as written', async () => {
  const tagArb = fc.record({
    tags: fc.dictionary(fc.constantFrom('TITLE', 'ARTIST', 'ALBUMARTIST', 'ALBUM', 'DATE', 'GENRE'), valueArb, { maxKeys: 6 }),
    track: fc.option(fc.tuple(fc.integer({ min: 1, max: 999 }), fc.nat(999)), { nil: null }),
    disc: fc.option(fc.tuple(fc.integer({ min: 1, max: 9 }), fc.nat(9)), { nil: null }),
    originalDate: fc.option(valueArb, { nil: null }),
    cover: fc.option(pictureArb, { nil: null }),
    moovLast: fc.boolean(),
  });
  await fc.assert(fc.asyncProperty(tagArb, async ({ tags, track, disc, originalDate, cover, moovLast }) => {
    const bytes = buildM4a({
      tags, track, disc, moovLast,
      freeform: originalDate ? { ORIGINALDATE: originalDate } : {},
      cover: cover && { png: cover.mime === 'image/png', data: cover.data },
    });
    const pair = ([n, total]) => [total ? `${n}/${total}` : String(n)];
    const expected = Object.fromEntries(Object.entries(tags).map(([k, v]) => [k, [v.trim()]]));
    if (track) expected.TRACKNUMBER = pair(track);
    if (disc) expected.DISCNUMBER = pair(disc);
    if (originalDate) expected.ORIGINALDATE = [originalDate.trim()];
    const meta = await parseMp4(reader(bytes));
    assert.deepEqual(meta.tags, expected);
    assertPicture(bytes, meta.picture, cover);
  }));
});

// ----------------------------------------------------------- paths and tags

/** A folder or file name: no slash, and not a disc folder ("CD1"), which has a meaning of its own. */
const nameArb = text({ minLength: 1, maxLength: 12 }).filter((s) => !s.includes('/') && s.trim() !== '' && !/^(cd|disc|disk)[\s._-]*\d+$/i.test(s));

test('a path "Artist/Album/NN - Title.ext" gives back its artist, album, number and title', () => {
  // Not a title that starts with a digit or with what separates the number
  // from the title: "01 -a.flac" is read as "01 -" + "a". (So is
  // "01 ...Baby One More Time.mp3", the first dot lost; rare enough in files
  // without a title tag to leave alone, as changing it re-reads every file.)
  // No "_" either: a file name's underscores are read as spaces.
  const titleArb = nameArb.filter((t) => t === t.trim() && !t.includes('_') && !/^[\d\-).]/.test(t));
  const arb = fc.record({
    parents: fc.array(nameArb, { maxLength: 2 }),
    artist: nameArb,
    album: nameArb,
    disc: fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
    trackNo: fc.integer({ min: 1, max: 999 }),
    separator: fc.constantFrom(' - ', '. ', '_', ' ', ') ', '-'),
    title: titleArb,
    ext: fc.constantFrom('flac', 'mp3', 'm4a'),
  });
  fc.assert(fc.property(arb, ({ parents, artist, album, disc, trackNo, separator, title, ext }) => {
    const number = String(trackNo).padStart(2, '0');
    const path = [...parents, artist, album, ...(disc ? [`CD${disc}`] : []), `${number}${separator}${title}.${ext}`].join('/');
    assert.deepEqual(guessFromPath(path), { title, trackNo, discNo: disc, album, artist });
  }));
});

test('dirOf and baseOf split a path at its last slash', () => {
  fc.assert(fc.property(fc.array(nameArb, { minLength: 1, maxLength: 4 }), (parts) => {
    const path = parts.join('/');
    assert.equal(baseOf(path), parts.at(-1));
    assert.equal(dirOf(path), parts.slice(0, -1).join('/'));
  }));
});

test('splitGenres: each genre once (case aside), none empty, and a second time changes nothing', () => {
  const genreValue = fc.array(fc.oneof(text({ maxLength: 8 }), fc.constantFrom(';', '\u0000', ' ; ', 'Rock', 'rock')), { maxLength: 6 }).map((p) => p.join(''));
  fc.assert(fc.property(fc.array(genreValue, { maxLength: 4 }), (values) => {
    const genres = splitGenres(values);
    for (const g of genres) {
      // eslint-disable-next-line no-control-regex -- NUL separates ID3v2.4 values
      assert.ok(g !== '' && g === g.trim() && !/[;\u0000]/.test(g) && !/\s\s/.test(g), `${JSON.stringify(g)} is a tidy genre`);
    }
    assert.equal(new Set(genres.map((g) => g.toLowerCase())).size, genres.length, 'no genre twice');
    assert.deepEqual(splitGenres(genres), genres);
  }));
});

test('makeTrack gives a usable record for any tags and any path', () => {
  const KEYS = ['TITLE', 'ARTIST', 'ALBUMARTIST', 'ALBUM ARTIST', 'ALBUM', 'TRACKNUMBER', 'DISCNUMBER', 'DATE', 'ORIGINALDATE', 'GENRE', 'COMPILATION'];
  const tagsArb = fc.dictionary(fc.constantFrom(...KEYS), fc.array(fc.oneof(text(), fc.string(), fc.constantFrom('0', '1', '3/12', '-1', '1976-10-11', 'Unknown artist', 'Track 3', 'Live (CD 2)')), { maxLength: 3 }));
  const pathArb = fc.array(fc.oneof(nameArb, fc.constantFrom('CD2', 'Disc 1', '01 - x.flac', '.flac')), { minLength: 1, maxLength: 4 }).map((p) => p.join('/'));
  fc.assert(fc.property(pathArb, fc.option(tagsArb, { nil: null }), (path, tags) => {
    const t = makeTrack(path, { size: 1, mtime: 2 }, tags && { tags });
    for (const field of ['title', 'artist', 'album']) assert.ok(typeof t[field] === 'string' && t[field] !== '', `${field} is ${JSON.stringify(t[field])}`);
    // 0 only from a file name: "00 - Hidden track.flac" sorts first.
    for (const field of ['trackNo', 'discNo']) assert.ok(t[field] === null || (Number.isInteger(t[field]) && t[field] >= 0), `${field} is ${t[field]}`);
    for (const field of ['year', 'originalYear']) assert.ok(t[field] === null || (Number.isInteger(t[field]) && t[field] >= 0 && t[field] <= 9999), `${field} is ${t[field]}`);
    assert.ok(Array.isArray(t.genres) && t.genres.every((g) => typeof g === 'string' && g !== ''));
    assert.equal(typeof t.compilation, 'boolean');
    assert.ok(t.guessed.every((f) => ['title', 'artist', 'album'].includes(f)));
    assert.deepEqual(structuredClone(t), t, 'can be stored in IndexedDB');
  }));
});
