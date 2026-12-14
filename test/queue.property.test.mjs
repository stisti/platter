// Model-based property test of the play queue (queue.js): fast-check plays
// random sequences of what the user can do to a queue (play an album, add,
// play next, remove, drag, skip, shuffle, a rescan pruning songs, a reload
// restoring the saved queue) and after every step checks the queue against
// rules and against a model: the order the queue would have without shuffle.
// How to run it with more inputs or a given seed: test/helpers/fc.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PlayQueue } from '../app/js/queue.js';
import fc from './helpers/fc.mjs';
import { seededRandom } from './helpers/fuzz.mjs';

const uids = (entries) => entries.map((e) => e.uid);
const ids = (entries) => entries.map((e) => e.id);

/** A few songs, so the same one is often queued twice. */
const songIds = fc.array(fc.constantFrom('a', 'b', 'c', 'd', 'e'), { maxLength: 6 });

/**
 * What must hold after every step. `model.order` is the queue's entries (by
 * uid) in the order they would play without shuffle: with shuffle off that is
 * the queue; with it on, the order turning shuffle off goes back to.
 */
function checkQueue(model, q) {
  assert.equal(q.index === -1, q.length === 0, 'there is a current entry exactly when the queue is not empty');
  assert.ok(q.index >= -1 && q.index < q.length, `index ${q.index} in a queue of ${q.length}`);
  assert.equal(new Set(uids(q.items)).size, q.length, 'every entry is there once');
  if (q.shuffle) {
    assert.deepEqual(uids(q._original), model.order, 'the order to go back to');
    assert.deepEqual([...uids(q.items)].sort(), [...model.order].sort(), 'the shuffled queue has the same entries');
  } else {
    assert.equal(q._original, null);
    assert.deepEqual(uids(q.items), model.order);
  }
}

/** Runs `step` on the queue and checks what it must not change: the current entry, unless it goes. */
function keepsCurrent(q, step) {
  const current = q.current();
  step();
  if (current && q.items.includes(current)) assert.equal(q.current(), current, 'the current entry stays current');
}

class SetQueue {
  constructor(list, start) {
    this.list = list;
    this.start = start;
  }
  check = () => true;
  run(model, real) {
    const q = real.q;
    const start = this.start === null ? null : this.start % Math.max(1, this.list.length);
    q.set(this.list, start);
    model.order = uids(q.shuffle ? q._original : q.items);
    assert.deepEqual(ids(q.shuffle ? q._original : q.items), this.list, 'the songs as given');
    if (this.list.length && start !== null) assert.equal(q.current().id, this.list[start], 'the chosen song plays first');
    checkQueue(model, q);
  }
  toString = () => `set(${JSON.stringify(this.list)}, ${this.start})`;
}

class Add {
  constructor(list, next) {
    this.list = list;
    this.next = next;
  }
  check = () => true;
  run(model, real) {
    const q = real.q;
    const current = q.current();
    keepsCurrent(q, () => {
      const added = this.next ? q.addNext(this.list) : q.add(this.list);
      if (this.next) {
        const at = current ? model.order.indexOf(current.uid) + 1 : 0;
        model.order.splice(at, 0, ...uids(added));
        if (current) assert.deepEqual(q.items.slice(q.index + 1, q.index + 1 + added.length), added, 'plays right after the current song');
      } else {
        model.order.push(...uids(added));
        assert.deepEqual(q.items.slice(q.length - added.length), added, 'goes to the end');
      }
    });
    checkQueue(model, q);
  }
  toString = () => `${this.next ? 'addNext' : 'add'}(${JSON.stringify(this.list)})`;
}

class Remove {
  constructor(at) {
    this.at = at;
  }
  check = (model) => model.order.length > 0;
  run(model, real) {
    const q = real.q;
    const at = this.at % q.length;
    const entry = q.items[at];
    const wasCurrent = q.current() === entry;
    keepsCurrent(q, () => assert.equal(q.remove(at), wasCurrent, 'tells whether it removed the current song'));
    model.order.splice(model.order.indexOf(entry.uid), 1);
    checkQueue(model, q);
  }
  toString = () => `remove(${this.at})`;
}

class Move {
  constructor(from, to) {
    this.from = from;
    this.to = to;
  }
  check = (model) => model.order.length > 0;
  run(model, real) {
    const q = real.q;
    const [from, to] = [this.from % q.length, this.to % q.length];
    const entry = q.items[from];
    keepsCurrent(q, () => q.move(from, to));
    assert.equal(q.items[to], entry, 'the entry is where it was dragged');
    if (!q.shuffle) model.order = uids(q.items);
    checkQueue(model, q);
  }
  toString = () => `move(${this.from}, ${this.to})`;
}

/** Skipping and jumping move around the queue without changing it. */
class Navigate {
  constructor(how, arg) {
    this.how = how;
    this.arg = arg;
  }
  check = () => true;
  run(model, real) {
    const q = real.q;
    const before = uids(q.items);
    if (this.how === 'next') q.next({ auto: this.arg % 2 === 0 });
    else if (this.how === 'prev') q.prev();
    else if (this.how === 'jump') q.jump(q.length ? this.arg % q.length : 0);
    else q.cycleRepeat();
    assert.deepEqual(uids(q.items), before, 'the queue itself is unchanged');
    checkQueue(model, q);
  }
  toString = () => `${this.how}(${this.arg})`;
}

class Shuffle {
  constructor(on) {
    this.on = on;
  }
  check = () => true;
  run(model, real) {
    const q = real.q;
    const played = q.items.slice(0, q.index + 1);
    keepsCurrent(q, () => q.setShuffle(this.on));
    if (this.on) assert.deepEqual(q.items.slice(0, played.length), played, 'what has played stays where it was');
    checkQueue(model, q);
  }
  toString = () => `setShuffle(${this.on})`;
}

/** A rescan found some songs gone. */
class Prune {
  constructor(gone) {
    this.gone = gone;
  }
  check = () => true;
  run(model, real) {
    const q = real.q;
    const current = q.current();
    const exists = (id) => !this.gone.includes(id);
    keepsCurrent(q, () => assert.equal(q.prune(exists), !current || exists(current.id), 'tells whether the current song survived'));
    assert.ok(q.items.every((e) => exists(e.id)), 'no gone song is left');
    const kept = new Set(uids(q.items));
    model.order = model.order.filter((uid) => kept.has(uid));
    checkQueue(model, q);
  }
  toString = () => `prune(gone: ${JSON.stringify(this.gone)})`;
}

/** The app was closed and opened again: the queue comes back from what it saved. */
class Reload {
  check = () => true;
  run(model, real) {
    const old = real.q;
    const saved = JSON.parse(JSON.stringify(old));
    const q = new PlayQueue({ random: real.random });
    q.restore(saved);
    assert.deepEqual(ids(q.items), ids(old.items));
    assert.equal(q.index, old.index);
    assert.equal(q.shuffle, old.shuffle);
    assert.equal(q.repeat, old.repeat);
    // The restored entries are new objects: carry the model over by position.
    model.order = model.order.map((uid) => q.items[old.items.findIndex((e) => e.uid === uid)].uid);
    real.q = q;
    checkQueue(model, q);
  }
  toString = () => 'reload()';
}

const commands = fc.commands([
  fc.tuple(songIds, fc.option(fc.nat(9), { nil: null })).map(([list, start]) => new SetQueue(list, start)),
  fc.tuple(songIds, fc.boolean()).map(([list, next]) => new Add(list, next)),
  fc.nat(9).map((at) => new Remove(at)),
  fc.tuple(fc.nat(9), fc.nat(9)).map(([from, to]) => new Move(from, to)),
  fc.tuple(fc.constantFrom('next', 'prev', 'jump', 'repeat'), fc.nat(9)).map(([how, arg]) => new Navigate(how, arg)),
  fc.boolean().map((on) => new Shuffle(on)),
  fc.subarray(['a', 'b', 'c', 'd', 'e']).map((gone) => new Prune(gone)),
  fc.constant(new Reload()),
], { maxCommands: 40 });

test('the play queue keeps its rules and its un-shuffled order through anything the user does', () => {
  fc.assert(fc.property(fc.integer({ min: 1 }), commands, (seed, cmds) => {
    const random = seededRandom(seed).next;
    fc.modelRun(() => ({ model: { order: [] }, real: { q: new PlayQueue({ random }), random } }), cmds);
  }));
});

test('shuffle plays every song of the queue exactly once', () => {
  fc.assert(fc.property(fc.integer({ min: 1 }), songIds, fc.option(fc.nat(9), { nil: null }), (seed, list, start) => {
    const q = new PlayQueue({ random: seededRandom(seed).next });
    q.setShuffle(true);
    q.set(list, list.length && start !== null ? start % list.length : null);
    const played = [];
    for (let entry = q.current(); entry; entry = q.next({ auto: true })) played.push(entry.id);
    assert.deepEqual([...played].sort(), [...list].sort());
  }));
});
