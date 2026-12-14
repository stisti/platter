// fast-check arbitraries (generators) of Platter's own data for the property
// tests: music folders as track records, made by the real makeTrack() from
// generated tags and paths.
//
// The names come from small pools on purpose. Collisions are where the
// library logic does its work (the same album in two folders, "ABBA" and
// "abba", a FLAC and an AAC copy of one song, untagged tracks next to tagged
// ones), and random strings would almost never collide.

import { makeTrack } from '../../app/js/tags.js';
import fc from './fc.mjs';

export const ARTISTS = ['ABBA', 'abba', 'The Band', 'Band', 'Björk', 'Björk', 'Sade', 'Sade feat. Ray', 'Unknown artist'];
export const ALBUMS = ['Gold', 'gold ', 'Arrival', 'Debut', 'Live [Disc 2]', 'Hits (CD 1)', 'Hits', 'Unknown album (1.1.2000 12.00.00)'];
export const TITLES = ['Intro', 'intro', 'Waterloo', "Don't Stop", 'Track 3', 'Hyperballad', 'Smooth Operator', 'U.S.A.'];
export const GENRES = ['Pop', 'pop', 'Rock', 'Classic Rock', 'Jazz;Pop', 'Unknown genre', 'Elektroninen'];
const FOLDERS = ['ABBA', 'The Band', 'Björk', 'Compilations', 'Music'];
const FORMATS = ['flac', 'm4a', 'mp3'];

/** `arb`, or null (missing) `missing` times in `outOf`. Shrinks toward null. */
const orNull = (arb, missing, outOf) => fc.oneof({ arbitrary: fc.constant(null), weight: missing }, { arbitrary: arb, weight: outOf - missing });
const sometimes = (arb) => orNull(arb, 1, 3);
const rarely = (arb) => orNull(arb, 2, 3);

/** Tags as a parser returns them: TAG -> [value]. Any of them may be missing. */
export const tagsArb = fc
  .record({
    TITLE: sometimes(fc.constantFrom(...TITLES)),
    ARTIST: sometimes(fc.constantFrom(...ARTISTS)),
    ALBUMARTIST: rarely(fc.constantFrom(...ARTISTS)),
    ALBUM: sometimes(fc.constantFrom(...ALBUMS)),
    TRACKNUMBER: sometimes(fc.integer({ min: 1, max: 4 }).map(String)),
    DISCNUMBER: rarely(fc.constantFrom('1', '2', '1/2', '2/2')),
    DATE: sometimes(fc.constantFrom('1974', '1976-10-11', '2001', '2011')),
    ORIGINALDATE: rarely(fc.constantFrom('1974', '1976')),
    GENRE: sometimes(fc.constantFrom(...GENRES)),
    COMPILATION: orNull(fc.constant('1'), 4, 5),
  })
  .map((fields) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null).map(([k, v]) => [k, [v]])));

/** One audio file: where it is, what its tags say (none, for a file without tags), its size and time. */
export const fileArb = fc.record({
  dir: fc.tuple(fc.constantFrom(...FOLDERS), fc.constantFrom('Gold', 'Arrival', 'Debut', 'Hits', 'CD1', 'CD2')),
  disc: rarely(fc.constantFrom('CD1', 'Disc 2')),
  trackNo: fc.integer({ min: 1, max: 4 }),
  title: fc.constantFrom(...TITLES),
  fmt: fc.constantFrom(...FORMATS),
  tags: sometimes(tagsArb),
  size: fc.integer({ min: 1, max: 9 }).map((n) => n * 1000),
  mtime: fc.integer({ min: 0, max: 20 }).map((n) => 1_700_000_000_000 + n * 60_000),
  duration: sometimes(fc.integer({ min: 30, max: 400 })),
});

const pathOf = ({ dir, disc, trackNo, title, fmt }) =>
  [...dir, ...(disc ? [disc] : []), `${String(trackNo).padStart(2, '0')} - ${title}.${fmt}`].join('/');

/** The track record makeTrack() makes of a generated file. */
export function recordOf(file) {
  const { tags, size, mtime, duration } = file;
  return makeTrack(pathOf(file), { size, mtime }, tags ? { tags, duration } : null);
}

/**
 * The track records of a music folder, paths unique as on a real drive.
 * buildLibrary changes the records it is given, so a property must build from
 * a copy (structuredClone): fast-check reports the value it generated, and may
 * reuse it while shrinking.
 */
export const recordsArb = fc
  .uniqueArray(fileArb, { maxLength: 30, selector: pathOf })
  .map((files) => files.map(recordOf));
