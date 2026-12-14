// fast-check, set up for the property tests (test/*.property.test.mjs).
//
// A property test states a rule that must hold for every input ("rebuilding a
// library changes nothing", "a cut undoes a boost") and checks it against
// many generated inputs. When one fails, fast-check shrinks the input to the
// simplest one that still fails and reports it with the seed that found it.
//
// Each run uses a new random seed, so over time the tests try ever more
// inputs. To reproduce a failure, or to look harder:
//   PROPERTY_SEED=<seed from the report> node --test test/library.property.test.mjs
//   PROPERTY_RUNS=5000 node --test test/*.property.test.mjs

import fc from 'fast-check';

fc.configureGlobal({
  numRuns: Number(process.env.PROPERTY_RUNS) || 100,
  ...(process.env.PROPERTY_SEED ? { seed: Number(process.env.PROPERTY_SEED) } : {}),
});

export default fc;

const ALNUM = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];

/**
 * Pieces of text that tend to break text handling: accents precomposed and
 * combining, letters whose case mapping changes their length or depends on
 * the context, ligatures, unusual spaces, punctuation, other scripts and
 * characters outside the Basic Multilingual Plane (two UTF-16 code units).
 */
export const TRICKY = [
  ' ', '  ', '\t', ' ', ' ', '　', '﻿',
  '.', ',', "'", '’', '`', '´', '-', '_', '/', '(', ')', '[', ']', '&', ';', '=', '!', '?', '"',
  'é', 'é', 'Å', 'Å', 'ö', 'ä', 'ß', 'ẞ', 'İ', 'ı',
  'ﬁ', 'Ⅷ', '½', '²', 'Å', 'Σ', 'ς', 'Ж', 'א', 'ا',
  '中', 'あ', '한', '🎵', '👍🏽', '́',
];

/** Text that is mostly plain letters and digits, often with tricky pieces mixed in. */
export const text = ({ minLength = 0, maxLength = 12 } = {}) =>
  fc.array(fc.oneof({ arbitrary: fc.constantFrom(...ALNUM), weight: 3 }, { arbitrary: fc.constantFrom(...TRICKY), weight: 1 }), { minLength, maxLength })
    .map((pieces) => pieces.join(''));
