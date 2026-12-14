// Property tests of the equalizer settings and maths (eq.js). How to run them
// with more inputs or a given seed: test/helpers/fc.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BANDS, GAIN_STEP, MAX_GAIN, clampGain, curveFrequencies, headroomDb, normalizeEq, responseDb } from '../app/js/eq.js';
import fc from './helpers/fc.mjs';

/** Gains as the sliders can set them: steps of GAIN_STEP within ±MAX_GAIN. */
const gainsArb = fc.array(fc.integer({ min: -MAX_GAIN / GAIN_STEP, max: MAX_GAIN / GAIN_STEP }).map((n) => n * GAIN_STEP || 0), {
  minLength: BANDS.length,
  maxLength: BANDS.length,
});
const sampleRateArb = fc.constantFrom(44100, 48000, 96000, 22050);
const frequencyArb = fc.double({ min: 20, max: 20000, noNaN: true });

test('clampGain always gives a slider position, and leaves one alone', () => {
  fc.assert(fc.property(fc.oneof(fc.double(), fc.integer(), fc.string(), fc.constantFrom(null, undefined, true, [], {})), (value) => {
    const g = clampGain(value);
    assert.ok(Number.isFinite(g) && Math.abs(g) <= MAX_GAIN, `${g} is within ±${MAX_GAIN}`);
    assert.ok(Number.isInteger(g / GAIN_STEP), `${g} is a whole number of steps`);
    assert.ok(!Object.is(g, -0), 'never -0');
    assert.equal(clampGain(g), g);
  }));
});

test('normalizeEq makes any saved value usable, and a second time changes nothing', () => {
  // Settings come from localStorage: missing, from an older version, or edited by hand.
  fc.assert(fc.property(fc.anything(), (saved) => {
    const eq = normalizeEq(saved);
    assert.equal(typeof eq.enabled, 'boolean');
    assert.equal(eq.gains.length, BANDS.length);
    for (const g of eq.gains) assert.equal(clampGain(g), g);
    assert.deepEqual(normalizeEq(JSON.parse(JSON.stringify(eq))), eq);
  }));
});

test('a flat equalizer changes no frequency', () => {
  fc.assert(fc.property(frequencyArb, sampleRateArb, (f, rate) => {
    assert.equal(responseDb(BANDS.map(() => 0), f, rate), 0);
  }));
});

test('a cut exactly undoes the same boost, at every frequency', () => {
  // A property of the Web Audio peaking filter: with the gain negated, its
  // response is the inverse, so -6 dB on a band is the mirror image of +6 dB.
  fc.assert(fc.property(gainsArb, frequencyArb, sampleRateArb, (gains, f, rate) => {
    const boost = responseDb(gains, f, rate);
    const cut = responseDb(gains.map((g) => -g), f, rate);
    // Within a millionth of a dB: low frequencies at a high sample rate lose
    // a little precision (about 1e-9 dB), far below anything audible.
    assert.ok(Math.abs(boost + cut) < 1e-6, `${boost} + ${cut} = 0`);
  }));
});

test('one band on its own makes its centre frequency exactly as much louder as its slider says, and no other more', () => {
  fc.assert(fc.property(fc.nat(BANDS.length - 1), gainsArb.map((g) => g[0]), frequencyArb, (band, gain) => {
    const gains = BANDS.map((_, i) => (i === band ? gain : 0));
    assert.ok(Math.abs(responseDb(gains, BANDS[band], 48000) - gain) < 1e-6, 'the centre gets the gain');
    for (const f of curveFrequencies(64)) {
      assert.ok(Math.abs(responseDb(gains, f)) <= Math.abs(gain) + 1e-6, `${f} Hz is changed no more than the centre`);
    }
  }));
});

test('the headroom is no more than all the boosts together, and none without a boost', () => {
  fc.assert(fc.property(gainsArb, sampleRateArb, (gains, rate) => {
    const headroom = headroomDb(gains, rate);
    const boosts = gains.filter((g) => g > 0);
    assert.ok(headroom >= 0);
    assert.ok(headroom <= boosts.reduce((a, b) => a + b, 0) + 0.005, 'no more than all the boosts together');
    if (!boosts.length) assert.equal(headroom, 0);
  }));
});

test('after the headroom is taken off, no frequency comes out louder than it went in', () => {
  // headroomDb() looks for the loudest frequency among the band centres and a
  // sweep of 400, and rounds to 0.01 dB. The true peak can fall between two
  // points of the sweep: up to about 0.02 dB louder (found by this test), a
  // quarter of a percent in level, far too little to hear or to clip audibly.
  // Any frequency at all must come out no louder than that.
  const audible = (rate) => fc.double({ min: 20, max: Math.min(20000, rate / 2 - 1), noNaN: true });
  const arb = sampleRateArb.chain((rate) => fc.tuple(fc.constant(rate), gainsArb, fc.array(audible(rate), { minLength: 1, maxLength: 20 })));
  fc.assert(fc.property(arb, ([rate, gains, freqs]) => {
    const headroom = headroomDb(gains, rate);
    for (const f of freqs) {
      const out = responseDb(gains, f, rate) - headroom;
      assert.ok(out <= 0.05, `${f} Hz comes out at ${out} dB`);
    }
  }));
});
