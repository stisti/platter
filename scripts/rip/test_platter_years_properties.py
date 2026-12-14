"""Property tests for platter_years: rules that hold for every input, not only
for the examples in test_platter_years.py (property_settings.py says how many
inputs and how to repeat a failure). Run: npm run test:rip"""

import os
import sys
import tempfile
import unittest

from hypothesis import given, strategies as st

sys.path.insert(0, os.path.dirname(__file__))
import property_settings  # noqa: E402,F401
import platter_rip as pr  # noqa: E402
import platter_years as py  # noqa: E402
from strategies import discs, read_toc_response  # noqa: E402
from test_platter_years import mcdi_of  # noqa: E402

# Text as a tag may hold it: anything UTF-8 can carry, without blanks at the ends (read_file strips them).
# Half of it made of the characters a text file or a pattern may trip on.
tag_text = (st.text(st.characters(exclude_categories=['Cs']))
            | st.text(st.sampled_from('a #\n\t"\r[(.'))).map(str.strip)


class McdiProperties(unittest.TestCase):
    @given(discs(leading_data=st.just(False), trailing_data=st.just(False)))
    def test_the_mcdi_wmp_wrote_gives_the_disc_back(self, disc):
        _, toc = disc
        from_file = py.toc_from_mcdi(mcdi_of(toc))
        self.assertEqual((from_file.tracks, from_file.leadout), (toc.tracks, toc.leadout))

    @given(discs(leading_data=st.just(False), trailing_data=st.just(True)))
    def test_an_enhanced_cd_read_from_its_mcdi_has_the_disc_id_of_the_cd(self, disc):
        """WMP's MCDI of an Enhanced CD lists the data track as one more track; the
        variant without it must be the disc MusicBrainz knows, as reading the CD gives."""
        entries, _ = disc
        *tracks, (_, _, disc_end) = entries
        wmp = py.toc_from_mcdi(mcdi_of(pr.Toc([(n, lba) for n, _, lba in tracks], disc_end)))
        self.assertEqual(py.without_last_track(wmp).musicbrainz_id(),
                         pr.parse_toc(read_toc_response(entries)).musicbrainz_id())

    @given(st.data())
    def test_whatever_is_taken_for_an_mcdi_writes_back_as_itself(self, data):
        values = data.draw(st.lists(st.integers(0, 0x60000), max_size=8)
                           | st.lists(st.integers(0, 0x60000), min_size=2, max_size=8).map(sorted), 'values')
        count = data.draw(st.just(len(values) - 2) | st.integers(0, 100) | st.none(), 'track count')
        text = '+'.join('%X' % v for v in ([] if count is None else [count]) + values)
        toc = py.toc_from_mcdi(text)
        if toc is not None:
            self.assertEqual(mcdi_of(toc), text)

    @given(st.text())
    def test_any_text_is_an_mcdi_or_none_never_an_error(self, text):
        toc = py.toc_from_mcdi(text)
        if toc is not None:
            starts = [lba for _, lba in toc.tracks] + [toc.leadout]
            self.assertTrue(starts[0] >= 0 and all(a < b for a, b in zip(starts, starts[1:])), text)


# A title with something fold() keeps, on one line: like app/js/tags.js, the year tool
# takes a disc suffix only off a title without a line break.
titles = st.builds('{}{}'.format, tag_text.map(lambda t: t.replace('\n', ' ')), st.text('aé1', min_size=1))


class TextProperties(unittest.TestCase):
    @given(st.text())
    def test_fold_is_a_normal_form(self, s):
        """Folding twice changes nothing more: a folded name compares as itself."""
        self.assertEqual(py.fold(py.fold(s)), py.fold(s))

    @given(tag_text, tag_text)
    def test_artists_match_either_way_round(self, a, b):
        self.assertEqual(py.artists_match(a, b), py.artists_match(b, a))

    @given(tag_text)
    def test_an_artist_matches_itself_if_it_has_a_name(self, a):
        self.assertEqual(py.artists_match(a, a), bool(py.fold(a)))

    @given(titles, st.sampled_from(['[Disc {}]', '(Disc {})', '(CD{})', ' [disk {}]']),
           st.integers(1, 20))
    def test_our_title_with_a_disc_number_matches_theirs_without(self, title, suffix, n):
        self.assertTrue(py.titles_match(title + ' ' + suffix.format(n), title))


class PlanProperties(unittest.TestCase):
    @given(st.lists(st.fixed_dictionaries({
        'apply': st.sampled_from(['yes', 'no', 'check', 'same']), 'original_date': st.just('1985-06-04'),
        'current_year': st.none() | st.integers(1900, 2100), 'method': st.just('discid'),
        'album_artist': tag_text, 'album': tag_text, 'files': st.integers(1, 99),
        'release_group': st.just(''), 'note': tag_text}), max_size=4))
    def test_a_written_plan_reads_back_row_for_row(self, rows):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'plan.tsv')
            py.write_plan(path, rows)
            back = py.read_plan(path)
        self.assertEqual(back, [{k: '' if v is None else str(v) for k, v in row.items()} for row in rows])


# Names from a small set, so that files share them; some are a ripper's stand-ins.
artists = st.sampled_from([None, 'Unknown Artist', 'Tuntematon esittäjä', 'Kitaro', 'kitaro', 'Queen'])
albums = st.sampled_from([None, 'Unknown Album', 'Unknown album (26.9.2024 0.59.52)', 'Tunhuang',
                          'Tunhuang [Disc 2]', 'Innuendo'])
files = st.lists(st.builds(py.FileInfo, path=st.just(''), kind=st.just('flac'), album=albums,
                           album_artist=artists, artist=artists, year=st.none(),
                           mcdi=st.sampled_from([None, 'M1', 'M2']), original_date=st.none(),
                           protected=st.booleans()), max_size=10)


class GroupingProperties(unittest.TestCase):
    @given(files)
    def test_every_file_with_a_name_is_in_exactly_one_album(self, infos):
        albums = py.group_albums(infos)
        placed = [f for a in albums.values() for f in a.files]
        self.assertEqual(len(placed), len({id(f) for f in placed}), 'a file in two albums')
        for f in infos:
            named = (py.real(f.album_artist, py.PLACEHOLDER_ARTIST) or py.real(f.artist, py.PLACEHOLDER_ARTIST)) \
                and py.real(f.album, py.PLACEHOLDER_ALBUM)
            if f.protected:
                self.assertNotIn(f, placed, 'a protected file')
            elif named:
                self.assertIn(f, placed, 'a file with names left out')
        for key, album in albums.items():
            self.assertEqual(key, py.album_key(album.artist, album.title))

    @given(files)
    def test_the_files_of_one_cd_stay_together(self, infos):
        album_of = {id(f): key for key, a in py.group_albums(infos).items() for f in a.files}
        for mcdi in {f.mcdi for f in infos if f.mcdi}:
            self.assertLessEqual(len({album_of[id(f)] for f in infos if f.mcdi == mcdi and id(f) in album_of}), 1)


if __name__ == '__main__':
    unittest.main()
