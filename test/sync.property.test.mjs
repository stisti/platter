// Property test of Library sync (sync.js) around the app's core rule: the
// drive can vanish at any moment, and that must never cost a track. fast-check
// makes a library, changes the drive (songs removed, added, re-tagged), and
// unplugs it at any point of the next sync: while the folders are walked or
// while tags are read. How to run it with more inputs or a given seed:
// test/helpers/fc.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SUSPICIOUS_REMOVALS, syncLibrary } from '../app/js/sync.js';
import { emptyLibrary } from '../app/js/library.js';
import { readTrack } from '../app/js/tags.js';
import fc from './helpers/fc.mjs';
import { buildFlac, fakeDirectory, treeOf } from './helpers/media.mjs';
import { memoryTrackStore } from './helpers/trackstore.mjs';

const POOL = [];
for (const artist of ['A', 'B']) {
  for (const album of ['X', 'Y', 'Z']) {
    for (let n = 1; n <= 4; n++) POOL.push(`${artist}/${album}/0${n}.flac`);
  }
}

/** A music folder as a tree for fakeDirectory, from path -> {title, mtime}. */
function folderOf(files) {
  return treeOf([...files].map(([path, { title, mtime }]) => {
    const [ARTIST, ALBUM] = path.split('/');
    return [path, { data: buildFlac({ tags: { TITLE: title, ARTIST, ALBUM } }), lastModified: mtime }];
  }));
}

/**
 * Makes the drive go away after `steps` more looks at it: a folder listed or
 * a file's tags read. Folder trees are wrapped so listing them counts.
 */
function unplugAfter(steps, drive) {
  let left = steps ?? Infinity;
  const step = () => {
    if (--left < 0) drive.unplugged = true;
  };
  const wrap = (tree) =>
    new Proxy(tree, {
      ownKeys(target) {
        step();
        return Reflect.ownKeys(target);
      },
      get(target, key) {
        const value = target[key];
        return value && typeof value === 'object' && !value.data ? wrap(value) : value;
      },
    });
  return { wrap, step };
}

/** Before: which songs the library has. After: what happened to each song of the pool on the drive. */
const scenario = fc.record({
  before: fc.subarray(POOL),
  changes: fc.array(fc.constantFrom('same', 'same', 'gone', 'retagged', 'added'), { minLength: POOL.length, maxLength: POOL.length }),
  wrongDrive: fc.boolean(), // most of the library missing: a different or half-ready drive
  // A sync here takes about 9 steps and at most about 20 (a listing for each
  // folder, a read for each new or changed file); null: the drive stays.
  unplugAt: fc.option(fc.nat(20), { nil: null }),
  quiet: fc.boolean(), // an automatic scan, not one the user asked for
});

test('a sync never loses a track to a vanishing drive, and otherwise matches the drive', async () => {
  await fc.assert(fc.asyncProperty(scenario, async ({ before, changes, wrongDrive, unplugAt, quiet }) => {
    // The library as it was: synced from the drive it was then.
    const old = new Map(before.map((path) => [path, { title: `old ${path}`, mtime: 1000 }]));
    const store = memoryTrackStore();
    let lib = emptyLibrary();
    const first = await syncLibrary({ lib, root: fakeDirectory(folderOf(old)), store, readTrack, buildCovers: async () => {}, onLibrary: (l) => (lib = l) });
    assert.equal(first.status, 'done');

    // The drive now.
    const now = new Map();
    POOL.forEach((path, i) => {
      const change = wrongDrive && i % 5 !== 0 ? 'gone' : changes[i];
      if (old.has(path) && change === 'same') now.set(path, old.get(path));
      if (old.has(path) && change === 'retagged') now.set(path, { title: `new ${path}`, mtime: 2000 });
      if (!old.has(path) && change === 'added') now.set(path, { title: `new ${path}`, mtime: 2000 });
    });
    const storedBefore = structuredClone([...store.tracks.values()]);

    // fakeDirectory reads `unplugged` from the root it is given.
    const drive = { unplugged: false, reads: 0 };
    const plug = unplugAfter(unplugAt, drive);
    let shown = null;
    const outcome = await syncLibrary({
      lib,
      root: fakeDirectory(plug.wrap(folderOf(now)), 'Music', /** @type {any} */ (drive)),
      store,
      quiet,
      isAlive: async () => !drive.unplugged,
      readTrack: async (file, path) => {
        plug.step();
        if (drive.unplugged) throw new DOMException('gone', 'NotFoundError');
        return readTrack(file, path);
      },
      buildCovers: async () => {},
      onLibrary: (l) => (shown = l),
    });

    assert.ok(['done', 'interrupted'].includes(outcome.status), `status ${outcome.status}: ${outcome.error?.stack}`);
    const stored = [...store.tracks.keys()].sort();
    const shownPaths = [...(shown ?? lib).tracks.keys()].sort();
    assert.deepEqual(shownPaths, stored, 'the library shown is the library stored');

    const kept = storedBefore.every((r) => store.tracks.has(r.path));
    if (outcome.status === 'interrupted') {
      assert.ok(kept, 'an interrupted sync removes nothing');
      assert.equal(outcome.removed, 0);
    } else if (outcome.suspicious) {
      assert.ok(quiet, 'only an automatic scan is suspicious');
      assert.ok(kept, 'a suspicious scan removes nothing');
    } else {
      assert.deepEqual(stored, [...now.keys()].sort(), 'a complete sync stores what is on the drive');
      for (const [path, { title }] of now) assert.equal(store.tracks.get(path).title, title, `${path} as tagged now`);
      const removed = storedBefore.filter((r) => !now.has(r.path)).length;
      assert.equal(outcome.removed, removed);
      if (quiet) assert.ok(removed < SUSPICIOUS_REMOVALS || removed * 2 <= storedBefore.length, 'an automatic scan never removes most of the library');
    }
    // Whatever happened, every stored record is one that a drive really had.
    for (const r of store.tracks.values()) {
      const was = old.get(r.path)?.title;
      const is = now.get(r.path)?.title;
      assert.ok(r.title === was || r.title === is, `${r.path}: ${r.title}`);
    }
  }));
});
