"""Hypothesis settings for the property tests (test_*_properties.py), the Python
side of test/helpers/fc.mjs. Import it before defining any @given test.

Each run tries new random inputs. When a rule breaks, Hypothesis shrinks the
input to the smallest one that still breaks it, prints it ("Falsifying
example"), and prints a @reproduce_failure(...) line: paste that above the
test to repeat exactly that failure. Locally it also remembers the failure in
.hypothesis/ and tries it first next time.

PROPERTY_RUNS=5000 npm run test:rip tries more inputs per rule than the
default 100.
"""

import os

from hypothesis import settings

settings.register_profile(
    'platter',
    max_examples=int(os.environ.get('PROPERTY_RUNS', 100)),
    deadline=None,          # timing varies too much (numpy's first call, a busy CI machine) to fail on it
    print_blob=True,        # the @reproduce_failure line, so a CI failure can be repeated
)
settings.load_profile('platter')
