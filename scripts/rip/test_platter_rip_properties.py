"""Property tests for platter_rip: rules that hold for every disc, not only for
the examples in test_platter_rip.py. Hypothesis makes up the inputs and, when a
rule breaks, shrinks the input to the smallest one that still breaks it
(property_settings.py says how many inputs and how to repeat a failure).
Run: npm run test:rip"""

import os
import shlex
import struct
import sys
import unittest
from unittest import mock

import numpy as np
from hypothesis import example, given, strategies as st
from hypothesis.extra import numpy as nps

sys.path.insert(0, os.path.dirname(__file__))
import property_settings  # noqa: E402,F401
import platter_rip as pr  # noqa: E402
from strategies import discs, read_toc_response, toc_of_lengths  # noqa: E402
from test_platter_rip import Clock, FakeDrive, reference_checksums  # noqa: E402

SPS = pr.SAMPLES_PER_SECTOR
u32 = st.integers(0, 2**32 - 1)


# --------------------------------------------------------------------------
# Table of contents

class TocProperties(unittest.TestCase):
    @given(discs())
    def test_parse_toc_finds_the_audio_tracks_and_where_the_audio_ends(self, disc):
        entries, expected = disc
        toc = pr.parse_toc(read_toc_response(entries))
        self.assertEqual(toc.tracks, expected.tracks)
        self.assertEqual(toc.leadout, expected.leadout)
        self.assertEqual(toc.preemphasis, expected.preemphasis)
        self.assertEqual(toc.musicbrainz_id(), expected.musicbrainz_id())

    @given(discs())
    def test_cddb_id_holds_the_track_count_and_the_playing_time(self, disc):
        _, toc = disc
        cddb = toc.cddb_id()
        self.assertEqual(cddb & 0xff, len(toc.tracks))
        self.assertEqual(cddb >> 8 & 0xffff,
                         (toc.leadout + 150) // 75 - (toc.tracks[0][1] + 150) // 75)


# --------------------------------------------------------------------------
# AccurateRip

class AccurateRipProperties(unittest.TestCase):
    # A first or last track leaves out 5 sectors (2,940 samples) at its outer end;
    # the @examples are the lengths where that just fits or just doesn't.
    @given(nps.arrays(np.uint32, st.integers(0, 4 * 5 * SPS), elements=u32), st.booleans(), st.booleans())
    @example(np.ones(5 * SPS, np.uint32), True, False)
    @example(np.ones(10 * SPS, np.uint32), True, True)
    @example(np.ones(10 * SPS - 1, np.uint32), True, True)
    def test_checksums_equal_the_definition(self, samples, first, last):
        self.assertEqual(pr.accuraterip_checksums(samples, first, last),
                         reference_checksums([int(x) for x in samples], first, last))

    @given(st.data())
    def test_the_offset_search_finds_exactly_the_offsets_whose_checksum_is_wanted(self, data):
        raw = data.draw(nps.arrays(np.uint32, st.integers(1, 400), elements=u32), 'raw')
        length = data.draw(st.integers(1, len(raw)), 'length')
        base = data.draw(st.integers(0, len(raw) - 1), 'base')
        search = data.draw(st.integers(0, 50), 'search')

        def crc_at(k):
            s = base + k
            if s < 0 or s + length > len(raw):
                return None                                # the track would stick out of what was read
            return pr.accuraterip_checksums(raw[s:s + length], False, False)[0]

        crcs = {k: crc_at(k) for k in range(-search, search + 1)}
        wanted = {crcs[k] for k in data.draw(st.lists(st.sampled_from(list(crcs))), 'pressed at')}
        wanted |= set(data.draw(st.lists(u32), 'other pressings'))
        wanted.discard(None)
        self.assertEqual(pr.find_offset_candidates(raw, base, length, wanted, search),
                         [k for k, crc in crcs.items() if crc in wanted])

    @given(st.lists(st.lists(st.tuples(st.integers(0, 255), u32, u32), max_size=99)))
    def test_dbar_files_read_back(self, pressings):
        data = b''.join(struct.pack('<B3I', len(p), 1, 2, 3)
                        + b''.join(struct.pack('<BII', *t) for t in p) for p in pressings)
        self.assertEqual(pr.parse_accuraterip(data), [[(conf, crc) for conf, crc, _ in p] for p in pressings])


# --------------------------------------------------------------------------
# Reading

# A disc of 1-3 short tracks; FakeDrive's sample n holds n + 1. At least 4 sectors each:
# longer than any offset below, as a real track (4 seconds, 300 sectors) is longer than any real offset.
small_discs = st.lists(st.integers(4, 80), min_size=1, max_size=3).map(toc_of_lengths)


offsets = st.integers(-3 * SPS, 3 * SPS)    # real drives: a few hundred samples, either way


def what_the_track_holds(toc, i, offset):
    """The perfect read of track i: the disc's samples moved by the offset, zeros off the disc."""
    start, end = toc.span(i)
    n = np.arange(start * SPS + offset, end * SPS + offset)
    return np.where((n >= 0) & (n < toc.leadout * SPS), n + 1, 0).astype('<u4').tobytes()


class SpoilingDrive(FakeDrive):
    """A FakeDrive that Hypothesis can make misread: in any read, one sector may come
    back as noise never seen before, or the read may fail; a read that touches a
    `scratched` sector always fails. Every read takes `step` seconds."""

    def __init__(self, sectors, data, clock, step, scratched):
        super().__init__(sectors)
        self.data, self.clock, self.step, self.scratched = data, clock, step, scratched
        self.spoiled = 0

    def read_cd(self, lba, count):
        self.clock.now += self.step
        if self.scratched & set(range(lba, lba + count)):
            raise pr.ScsiError('read failed: scratch')
        good = super().read_cd(lba, count)
        fault = self.data.draw(st.sampled_from(['none'] * 14 + ['noise', 'failure']))
        if fault == 'none':
            return good
        self.spoiled += 1
        if fault == 'failure':
            raise pr.ScsiError('read failed')
        at = self.data.draw(st.integers(0, count - 1)) * pr.SECTOR
        noise = struct.pack('<I', 0x80000000 + self.spoiled) * (pr.SECTOR // 4)   # never the disc's own data
        return good[:at] + noise + good[at + pr.SECTOR:]


class ReaderProperties(unittest.TestCase):
    @given(small_discs, offsets, st.data())
    def test_a_read_is_the_track_moved_by_the_drive_offset(self, toc, offset, data):
        i = data.draw(st.integers(0, len(toc.tracks) - 1), 'track')
        reader = pr.Reader(FakeDrive(toc.leadout), toc, offset)
        raw, window = reader.read_track(i)
        self.assertEqual(reader.track_pcm(i, raw, window), what_the_track_holds(toc, i, offset))

    @given(small_discs, offsets, st.sampled_from([0, 1.0]), st.sampled_from([0, 5, 30]), st.data())
    def test_a_track_reported_clean_is_exactly_what_the_disc_holds(self, toc, offset, patience, step, data):
        """The rip may fail to get a track right, but it must never say so when it didn't:
        "no unsettled chunks and no unreadable sectors" has to mean the audio is right."""
        i = data.draw(st.integers(0, len(toc.tracks) - 1), 'track')
        scratched = data.draw(st.sets(st.integers(0, toc.leadout - 1), max_size=2), 'scratched sectors')
        clock = Clock()
        drive = SpoilingDrive(toc.leadout, data, clock, step, scratched)
        reader = pr.Reader(drive, toc, offset, patience=patience, clock=clock)
        reader.flush_cache = lambda near: None              # the fake has no cache
        with mock.patch.object(pr.time, 'sleep'):
            raw, window = reader.read_track(i)
            verified = reader.verify_track(i, raw, window, log=lambda msg: None)
        self.assertEqual(len(verified.raw), len(raw))
        pcm, perfect = reader.track_pcm(i, verified.raw, window), what_the_track_holds(toc, i, offset)
        if verified.uncertain == 0 and reader.unreadable == 0:
            self.assertEqual(pcm, perfect, 'reported clean, but wrong')
        if drive.spoiled == 0 and not scratched:
            self.assertEqual((verified.differing, verified.uncertain, reader.unreadable), (0, 0, 0))
            self.assertEqual(pcm, perfect)


# --------------------------------------------------------------------------
# Names and the backup command

# Any text, or text made of what a file name may not hold or end with (also blanks that don't look like one).
names = st.text() | st.text(st.sampled_from('a.:/ \t\xa0\u3000\u2028é'))


class NameProperties(unittest.TestCase):
    @given(names, st.integers(1, 200))
    def test_safe_names_follow_the_file_system_rules(self, name, limit):
        safe = pr.safe_name(name, limit)
        self.assertTrue(safe)
        self.assertIsNone(pr._UNSAFE.search(safe))
        self.assertFalse(safe.endswith('.'), 'Windows drops a trailing dot')
        self.assertEqual(safe, safe.strip(), 'no blank at either end, not even an invisible one')
        self.assertLessEqual(len(safe.encode()), max(limit, 1))

    @given(names, st.integers(1, 200))
    def test_a_safe_name_stays_as_it_is(self, name, limit):
        safe = pr.safe_name(name, limit)
        self.assertEqual(pr.safe_name(safe, limit), safe)


# Text made mostly of the characters that could go wrong in a command line.
tricky = st.text(st.sampled_from('ab /\'"\\$*;\t\nrs'), max_size=6) | st.text(max_size=6)
# Parts of one word of the command: plain text, or a placeholder.
parts = st.one_of(tricky.filter(lambda t: '%' not in t), st.sampled_from(['%s', '%r', '%%', '%d']))
folder_names = tricky.map(pr.safe_name)


class BackupProperties(unittest.TestCase):
    @given(st.lists(st.lists(parts, max_size=4), min_size=1, max_size=4),
           st.lists(folder_names, min_size=1, max_size=3), st.lists(folder_names, min_size=1, max_size=3))
    def test_each_word_stays_one_argument_with_only_its_placeholders_filled_in(self, words, dest, inside):
        dest = '/' + '/'.join(dest)
        folder = os.path.join(dest, *inside)
        filled = {'%s': folder, '%r': os.path.relpath(folder, dest), '%%': '%'}   # other "%x" stay as they are
        command = shlex.join(''.join(word) for word in words)
        self.assertEqual(pr.backup_argv(command, folder, dest),
                         [''.join(filled.get(p, p) for p in word) for word in words])


# --------------------------------------------------------------------------
# GnuDB

# A value as it may come from GnuDB: any text UTF-8 can carry but a carriage return
# (an xmcd line can't hold one).
xmcd_values = st.text(st.characters(exclude_categories=['Cs'], exclude_characters='\r'), max_size=40)


def xmcd_escape(value):
    return value.replace('\\', '\\\\').replace('\n', '\\n').replace('\t', '\\t')


CDDB_CATEGORIES = ['blues', 'classical', 'country', 'data', 'folk', 'jazz', 'misc', 'newage', 'reggae',
                   'rock', 'soundtrack']
one_line = st.text(st.characters(exclude_categories=['Cs', 'Cc', 'Zl', 'Zp']), min_size=1).map(str.strip).filter(bool)
# "Artist / Album", as a match lists it. Some artists start like a status code: "400 Blows".
cddb_titles = st.builds('{} / {}'.format, one_line | st.from_regex(r'[1-9]\d\d [A-Z][a-z]+', fullmatch=True),
                        one_line)


class GnuDBProperties(unittest.TestCase):
    @given(xmcd_values, st.lists(xmcd_values, min_size=1, max_size=12), st.sampled_from(['\n', '\r\n']),
           st.data())
    def test_an_entry_read_from_gnudb_has_the_titles_it_was_sent(self, dtitle, titles, newline, data):
        values = {'DTITLE': dtitle, **{f'TTITLE{i}': t for i, t in enumerate(titles)}}
        lines = ["210 rock 7a0a6f09 CD database entry follows (until terminating `.')", '# xmcd', '#']
        for key, value in values.items():
            # A long value goes on over several lines of the same key, split anywhere, even in an escape.
            text = xmcd_escape(value)
            cuts = sorted(data.draw(st.lists(st.integers(0, len(text)), max_size=3), key))
            lines += [f'{key}={text[a:b]}' for a, b in zip([0] + cuts, cuts + [len(text)])]
        answer = newline.join(lines + ['.']) + newline
        with mock.patch.object(pr, 'http_get', return_value=answer.encode()):
            entry = pr.parse_xmcd(pr.cddb('cddb read rock 7a0a6f09', 'hello'))
        self.assertEqual({k: entry.get(k) for k in values}, values)

    @given(st.lists(st.tuples(st.sampled_from(CDDB_CATEGORIES), u32.map('{:08x}'.format), cddb_titles),
                    min_size=1, max_size=5))
    def test_matches_are_matches_whatever_their_titles(self, matches):
        lines = ['210 Found exact matches, list follows (until terminating `.\')']
        lines += [f'{cat} {discid} {title}' for cat, discid, title in matches] + ['.']
        self.assertEqual(pr.parse_cddb_query(lines), (matches, []))


if __name__ == '__main__':
    unittest.main()
