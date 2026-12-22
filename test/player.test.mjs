// The player's rules about what plays next, in Node with stand-in <audio>
// elements. Real playback is tested in the browser (test/e2e).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { Player } from '../app/js/player.js';
import { FakeAudio } from './helpers/audio.mjs';

const realAudio = globalThis.Audio;
before(() => {
  globalThis.Audio = /** @type {any} */ (FakeAudio);
});
after(() => {
  globalThis.Audio = realAudio;
});

/** Lets everything the player has started finish (nothing here waits for a timer). */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A player with `ids` queued and playing from `start`; files in `missing` are not on the drive. */
async function playing(ids, start = 0, { missing = [], paused = false } = {}) {
  FakeAudio.made.length = 0;
  const gone = new Set(); // no longer in the library
  const player = new Player({
    source: /** @type {any} */ ({
      check: async () => 'connected',
      getFile: async (path) => {
        if (missing.includes(path)) throw Object.assign(new Error(path), { code: 'missing-file' });
        return new Blob([path]);
      },
    }),
    getTrack: (id) => (gone.has(id) ? undefined : { path: id, title: id, duration: 100 }),
  });
  const errors = [];
  player.addEventListener('error', (event) => errors.push(event.detail.track?.title));
  await player.playQueue(ids, start);
  if (paused) player.pause();
  await settle();
  assert.equal(player.state, paused ? 'paused' : 'playing');
  const plays = () => FakeAudio.made.reduce((n, el) => n + el.plays, 0);
  const before = plays();
  return { player, gone, errors, startedAgain: () => plays() > before };
}

const now = (player) => [player.track?.title ?? null, player.state];

test('a song that fails to load while paused is skipped without starting the music', async () => {
  const { player, errors, startedAgain } = await playing(['a', 'b', 'c'], 0, { missing: ['b'], paused: true });
  player.removeFromQueue(0);
  await settle();
  assert.deepEqual(now(player), ['c', 'paused']);
  assert.deepEqual(errors, ['b']);
  assert.equal(startedAgain(), false);
});

test('a song that turns out unplayable while paused is skipped without starting the music', async () => {
  const { player, errors, startedAgain } = await playing(['a', 'b', 'c'], 0, { paused: true });
  player.removeFromQueue(0);
  await settle();
  player.el.fail();
  await settle();
  assert.deepEqual(now(player), ['c', 'paused']);
  assert.deepEqual(errors, ['b']);
  assert.equal(startedAgain(), false);
});

test('a song that fails to load while playing is skipped, and the music goes on', async () => {
  const { player } = await playing(['a', 'b', 'c'], 0, { missing: ['b'] });
  player.next();
  await settle();
  assert.deepEqual(now(player), ['c', 'playing']);
  const other = await playing(['a', 'b']);
  other.player.el.fail();
  await settle();
  assert.deepEqual(now(other.player), ['b', 'playing']);
});

test('a rescan that removes the paused song, next to a missing one, does not start the music', async () => {
  const { player, gone, startedAgain } = await playing(['a', 'b', 'c'], 0, { missing: ['b'], paused: true });
  gone.add('a');
  player.pruneQueue();
  await settle();
  assert.deepEqual(now(player), ['c', 'paused']);
  assert.equal(startedAgain(), false);
});

test('removing the last song while it plays ends the queue: it rewinds to the start and waits', async () => {
  for (const how of ['removed', 'pruned']) {
    const { player, gone, startedAgain } = await playing(['a', 'b', 'c'], 2);
    if (how === 'removed') player.removeFromQueue(2);
    else {
      gone.add('c');
      player.pruneQueue();
    }
    await settle();
    assert.deepEqual([...now(player), player.queue.index, player.currentTime], ['a', 'paused', 0, 0], how);
    assert.equal(startedAgain(), false, how);
  }
});

test('removing the playing song goes on with the one after it', async () => {
  const { player } = await playing(['a', 'b', 'c'], 1);
  player.removeFromQueue(1);
  await settle();
  assert.deepEqual(now(player), ['c', 'playing']);

  // A rescan removing the next song too skips over both.
  const more = await playing(['a', 'b', 'c', 'd'], 1);
  more.gone.add('b').add('c');
  more.player.pruneQueue();
  await settle();
  assert.deepEqual(now(more.player), ['d', 'playing']);
});

test('with repeat all, the first song follows the last one when that is removed', async () => {
  const { player } = await playing(['a', 'b', 'c'], 2);
  player.cycleRepeat();
  player.removeFromQueue(2);
  await settle();
  assert.deepEqual(now(player), ['a', 'playing']);
});

test('removing the only song leaves nothing to play', async () => {
  const { player } = await playing(['a']);
  player.cycleRepeat();
  player.removeFromQueue(0);
  await settle();
  assert.deepEqual([...now(player), player.queue.index], [null, 'idle', -1]);
});
