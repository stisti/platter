"""Shared pytest set-up for the ripper and year tool tests.

Hypothesis settings for the property tests (test_*_properties.py), the Python
side of test/helpers/fc.mjs. Each run tries new random inputs. When a rule
breaks, Hypothesis shrinks the input to the smallest one that still breaks it,
prints it ("Falsifying example"), and prints a @reproduce_failure(...) line:
paste that above the test to repeat exactly that failure. Locally it also
remembers the failure in .hypothesis/ and tries it first next time.

PROPERTY_RUNS=5000 npm run test:rip tries more inputs per rule than the
default 100.
"""

import os

import pytest
from hypothesis import settings

import platter_rip as pr

settings.register_profile(
    'platter',
    max_examples=int(os.environ.get('PROPERTY_RUNS', 100)),
    deadline=None,          # timing varies too much (numpy's first call, a busy CI machine) to fail on it
    print_blob=True,        # the @reproduce_failure line, so a CI failure can be repeated
)
settings.load_profile('platter')

# READ TOC response of a real disc (Kitaro, Tunhuang), as the drive returned it.
KITARO_TOC = bytes.fromhex(
    '00 52 01 09 00 10 01 00  00 00 00 21 00 10 02 00'
    '00 00 51 5c 00 10 03 00  00 00 94 55 00 10 04 00'
    '00 00 d5 3e 00 10 05 00  00 01 30 ea 00 10 06 00'
    '00 01 88 92 00 10 07 00  00 01 d5 18 00 10 08 00'
    '00 02 30 b9 00 10 09 00  00 02 7f 74 00 10 aa 00'
    '00 02 ef e3')


@pytest.fixture
def kitaro():
    """The table of contents of a real disc: 9 tracks, known to MusicBrainz."""
    return pr.parse_toc(KITARO_TOC)


@pytest.fixture
def logs():
    """Collects what the code under test logs: pass `logs.append` as its log."""
    return []


@pytest.fixture
def sleeps(monkeypatch):
    """No waiting: time.sleep returns at once and records how long it was asked to sleep."""
    asked = []
    monkeypatch.setattr(pr.time, 'sleep', asked.append)
    return asked
