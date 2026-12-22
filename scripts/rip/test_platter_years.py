"""Tests for platter_years. Run: npm run test:rip"""

import argparse
import os
import struct

import mutagen.flac
import mutagen.mp4
import numpy as np
import pytest
import soundfile

import platter_years as py
from helpers import mcdi_of


class TestMcdi:
    def test_gives_the_same_disc_id_as_reading_the_cd(self, kitaro):
        from_file = py.toc_from_mcdi(mcdi_of(kitaro))
        assert from_file.musicbrainz_id() == kitaro.musicbrainz_id()
        assert from_file.musicbrainz_toc() == kitaro.musicbrainz_toc()

    def test_a_real_wmp_value(self):
        toc = py.toc_from_mcdi(
            '11+96+48A3+71A0+A820+E58D+1266F+1670B+19A69+1D04C+21AC5+27713+2ED79+34742+37D8E+3B038+3EEB6+4B0E6+50AFA'
        )
        assert len(toc.tracks) == 17
        assert toc.tracks[0] == (1, 0)
        assert toc.leadout == 0x50AFA - 150

    @pytest.mark.parametrize('text', ['', 'x', '3+96+100', '2+96+50+100', 'zz+96+100+200', '1+10+200'])
    def test_rejects_nonsense(self, text):
        assert py.toc_from_mcdi(text) is None

    def test_enhanced_cd_variant_drops_the_data_track(self):
        toc = py.toc_from_mcdi('3+96+5000+20000+30000')
        alt = py.without_last_track(toc)
        assert [n for n, _ in alt.tracks] == [1, 2]
        assert alt.leadout == toc.tracks[2][1] - 11400

    def test_no_enhanced_cd_variant_when_the_last_track_is_too_close(self):
        # A real disc: track 19 starts 7,000 sectors after track 18, less than the 11,400 data gap.
        toc = py.toc_from_mcdi(
            '13+B7+2B64+6557+830E+ACE2+DD7A+12674+156A6+18702+1B9C2+1EC85+231E0+26CDA'
            '+2B23C+2EB12+31BB2+35E06+3857C+39F60+3F28C'
        )
        assert len(toc.tracks) == 19
        assert py.without_last_track(toc) is None


class TestText:
    @pytest.mark.parametrize(
        'ours, theirs',
        [
            ('Live 1975-85 [Disc 2]', 'Live/1975–85'),
            ('Born in the U.S.A.', 'Born In The USA'),
            ('Minimum-Maximum (Live)', 'Minimum‐Maximum'),
            ('Tuuleen piirretyt vuodet', 'Tuuleen Piirretyt Vuodet'),
            ('X & Y', 'X&Y'),
            ('Hunting High & Low', 'Hunting High and Low'),
            ('Light and Shade', 'Light + Shade'),
        ],
    )
    def test_titles_match_across_punctuation_disc_suffix_and_brackets(self, ours, theirs):
        assert py.titles_match(ours, theirs)

    def test_other_titles_do_not_match(self):
        assert not py.titles_match('Born to Run', 'Born in the U.S.A.')

    @pytest.mark.parametrize(
        'ours, theirs',
        [
            ('Tres Lunas', 'Tr3s Lunas'),
            ('Alchemy (Live)', 'Alchemy: Dire Straits Live'),
            ('R.E.T.R.O.', 'R.E.T.R.O'),
        ],
    )
    def test_look_alike_titles_are_similar(self, ours, theirs):
        assert py.titles_similar(ours, theirs)

    def test_look_alike_titles_count_only_for_name_searches(self):
        assert not py.titles_match('Tres Lunas', 'Tr3s Lunas')
        assert not py.titles_similar('Hits', 'Hits of the 80s'), 'too short to be a prefix match'
        assert not py.titles_similar('Born to Run', 'Born in the U.S.A.')

    @pytest.mark.parametrize(
        'ours, theirs',
        [
            (
                'Howard Shelley: City Of London Sinfonia',
                'Wolfgang Amadeus Mozart; City of London Sinfonia, Howard Shelley',
            ),
            ('a-ha', 'a‐ha'),
            ('Bruce Springsteen', 'Bruce Springsteen & The E Street Band'),
            ('Eri Esittäjiä', 'Various Artists'),
        ],
    )
    def test_artists_match_wmp_classical_credits_and_various_artists(self, ours, theirs):
        assert py.artists_match(ours, theirs)

    @pytest.mark.parametrize('ours, theirs', [('Various Artists', 'Queen'), ('Peter Gabriel', 'Queen')])
    def test_other_artists_do_not_match(self, ours, theirs):
        assert not py.artists_match(ours, theirs)

    @pytest.mark.parametrize('name', sorted(py.VARIOUS))
    def test_the_various_artists_names_are_folded(self, name):
        assert py.fold(name) == name

    @pytest.mark.parametrize(
        'title, search',
        [
            ('Something That You Said - EP', ('Something That You Said', 'EP')),
            ('Hey - Single', ('Hey', 'Single')),
            ('Greatest Hits (CD 2)', ('Greatest Hits', None)),
        ],
    )
    def test_search_title_takes_the_itunes_type_suffix_off(self, title, search):
        assert py.search_title(title) == search


def info(path='a.flac', album='A', album_artist='X', artist=None, year=None, mcdi=None, original=None, kind='flac'):
    return py.FileInfo(path, kind, album, album_artist, artist, year, mcdi, original, False)


class TestGrouping:
    def test_tracks_of_one_cd_stay_together_despite_stand_in_tags(self):
        albums = py.group_albums(
            [
                info('1.flac', 'Tuntematon albumi (26.9.2024 0.59.52)', 'Tuntematon esittäjä', mcdi='M'),
                info('2.flac', 'Super Hits', 'Bonnie Tyler', mcdi='M', year=1999),
                info('3.flac', 'Super Hits', 'Bonnie Tyler', mcdi='M', year=1999),
            ]
        )
        (album,) = albums.values()
        assert (album.artist, album.title, len(album.files)) == ('Bonnie Tyler', 'Super Hits', 3)
        assert album.current_year == 1999

    def test_discs_and_copies_of_one_album_are_one_row(self):
        albums = py.group_albums(
            [
                info('a/1.flac', 'Live 1975-85 [Disc 1]', 'Bruce Springsteen', mcdi='D1'),
                info('a/2.flac', 'Live 1975-85 [Disc 2]', 'Bruce Springsteen', mcdi='D2'),
                info('b/1.m4a', 'Live 1975-85', 'bruce springsteen', kind='m4a'),
            ]
        )
        (album,) = albums.values()
        assert album.mcdis == ['D1', 'D2']

    def test_albums_named_with_symbols_stay_apart(self):
        albums = py.group_albums([info(f'{t}.m4a', t, 'Ed Sheeran', kind='m4a') for t in '÷×=+'])
        assert sorted(a.title for a in albums.values()) == sorted('÷×=+')
        assert not py.titles_match('÷', '×')

    def test_files_without_names_are_left_out(self):
        assert py.group_albums([info(album=None, album_artist=None)]) == {}


def release(group_id, title, date, kind='Album', secondary=(), artist='Bruce Springsteen'):
    return {
        'artist-credit': [{'name': artist, 'joinphrase': ''}],
        'release-group': {
            'id': group_id,
            'title': title,
            'first-release-date': date,
            'primary-type': kind,
            'secondary-types': list(secondary),
        },
    }


def album(title='Live 1975-85', artist='Bruce Springsteen'):
    return py.Album(py.album_key(artist, title), artist, title)


class TestDiscDecision:
    def test_exact_disc_id_with_one_album_is_a_yes(self):
        m = py.from_disc_lookup(
            album(), {'id': 'x', 'releases': [release('g1', 'Live/1975–85', '1986-11-10')] * 2}, exact=True
        )
        assert (m.method, m.decision, m.date, m.group_id) == ('discid', 'yes', '1986-11-10', 'g1')

    def test_near_match_with_the_same_title_and_artist_is_a_yes(self):
        m = py.from_disc_lookup(album(), {'releases': [release('g1', 'Live/1975–85', '1986')]}, exact=False)
        assert (m.method, m.decision) == ('toc', 'yes')

    def test_near_match_with_the_same_title_by_another_artist_is_checked(self):
        res = {'releases': [release('g1', 'Greatest Hits', '1975', artist='ABBA')]}
        m = py.from_disc_lookup(album('Greatest Hits', 'Queen'), res, exact=False)
        assert (m.method, m.decision) == ('toc', 'check')
        assert 'ABBA' in m.note, 'says whose album it is'

    def test_near_match_with_another_title_by_the_same_artist_is_checked(self):
        m = py.from_disc_lookup(album(), {'releases': [release('g2', 'Tunnel of Love', '1987')]}, exact=False)
        assert m.decision == 'check', 'same artist, other title: a human decides'

    def test_near_match_with_neither_title_nor_artist_is_no_match(self):
        res = {'releases': [release('g3', 'Sea Story', '2021', artist='Someone')]}
        assert py.from_disc_lookup(album(), res, exact=False) is None, 'no evidence at all'

    def test_several_albums_on_one_disc_title_decides_or_human_checks(self):
        res = {
            'id': 'x',
            'releases': [
                release('g1', 'Greatest Hits', '1995', secondary=['Compilation']),
                release('g2', 'Live 1975-85', '1986'),
            ],
        }
        m = py.from_disc_lookup(album(), res, exact=True)
        assert (m.decision, m.group_id) == ('yes', 'g2')
        m = py.from_disc_lookup(album('Something else'), res, exact=True)
        assert (m.decision, m.group_id) == ('check', 'g2')  # the earlier one, flagged

    def test_near_match_with_unrelated_albums_falls_back_to_search(self):
        # What a fuzzy TOC lookup really returned for a Finnish Christmas CD.
        res = {
            'releases': [
                release('a', 'Greatest Hits', '1989', artist='Shakin’ Stevens'),
                release('b', 'LOVE HATE', '2026-09-09', artist='Someone'),
                release('c', 'From Outer Space To Inner Space', '1995', artist='Other'),
            ]
        }
        assert py.from_disc_lookup(album('Joulun Tunnelmia', 'Instrumental'), res, exact=False) is None

    def test_near_match_title_and_artist_must_both_agree_among_several(self):
        res = {
            'releases': [
                release('a', '20 Suosikkia', '1996', artist='Mamba'),
                release('b', '20 Suosikkia', '2004-02', artist='Egotrippi'),
                release('c', 'Das Nummer 1 Album!', '2010', artist='Various Artists'),
            ]
        }
        m = py.from_disc_lookup(album('20 Suosikkia', 'Egotrippi'), res, exact=False)
        assert (m.decision, m.group_id) == ('yes', 'b')

    def test_near_match_of_a_various_artists_cd_needs_the_title(self):
        res = {
            'releases': [
                release('a', 'Huge Club Tunes', '2005-11-01', artist='Various Artists'),
                release('b', 'Premium BEST', '2020-01-29', artist='Various Artists'),
            ]
        }
        assert (
            py.from_disc_lookup(album('Valkea Ruusu 20 Suosikkivalssia', 'Various Artists'), res, exact=False) is None
        )

    def test_nothing_found(self):
        assert py.from_disc_lookup(album(), {}, exact=False) is None


@pytest.fixture
def lookup(monkeypatch):
    """py.lookup of an album whose files say `current_year`, with the search finding `found`."""

    def lookup(found, current_year):
        monkeypatch.setattr(py, 'lookup_disc', lambda *args: None)
        monkeypatch.setattr(py, 'lookup_search', lambda *args: found)
        a = album()
        a.files = [info(year=current_year)]
        return py.lookup(a, False, print)

    return lookup


class TestLookup:
    def test_a_match_that_would_not_change_the_year_is_left_alone(self, lookup):
        assert lookup(py.Match('search', 'check', '1984-06-04', 'g'), 1984).decision == 'same'

    @pytest.mark.parametrize('current_year', [1986, None])
    def test_a_match_that_changes_the_year_keeps_its_decision(self, lookup, current_year):
        assert lookup(py.Match('discid', 'yes', '1985', 'g'), current_year).decision == 'yes'

    def test_no_date_is_a_no(self, lookup):
        assert lookup(py.Match('discid', 'yes', '', 'g'), 1986).decision == 'no'

    def test_no_match(self, lookup):
        assert lookup(None, 1986).method == 'none'


def group(gid, title, date, kind='Album', artist='Bruce Springsteen', score=100, secondary=()):
    return {
        'id': gid,
        'title': title,
        'first-release-date': date,
        'primary-type': kind,
        'score': score,
        'secondary-types': list(secondary),
        'artist-credit': [{'name': artist, 'joinphrase': ''}],
    }


class TestSearchDecision:
    def test_prefers_the_album_over_an_ep_of_the_same_name_and_always_asks(self):
        # MusicBrainz's own top hit for this search really is the EP.
        res = {
            'release-groups': [
                group('ep', 'Born in the U.S.A.', '1984', 'EP'),
                group('lp', 'Born in the U.S.A.', '1984-06-04'),
                group('x', 'Born to Run', '1975-08-25'),
            ]
        }
        m = py.from_search(album('Born in the U.S.A.'), res)
        assert (m.method, m.decision, m.group_id, m.date) == ('search', 'check', 'lp', '1984-06-04')
        assert 'also' in m.note

    def test_itunes_ep_suffix_picks_the_ep(self):
        res = {
            'release-groups': [
                group('lp', 'Something That You Said', '2003', artist='The Bangles'),
                group('ep', 'Something That You Said', '2003-05', 'EP', artist='The Bangles'),
            ]
        }
        assert py.from_search(album('Something That You Said - EP', 'The Bangles'), res).group_id == 'ep'

    def test_plain_album_before_live_or_compilation(self):
        res = {'release-groups': [group('live', 'Hits', '2001', secondary=['Live']), group('studio', 'Hits', '1990')]}
        assert py.from_search(album('Hits'), res).group_id == 'studio'

    def test_musicbrainz_spelling_is_found_but_exact_titles_rank_first(self):
        res = {
            'release-groups': [
                group('x', 'Tr3s Lunas', '2002-06-17', artist='Mike Oldfield'),
                group('y', 'Tres Lunas', '2002', artist='Mike Oldfield', secondary=['Compilation']),
            ]
        }
        assert py.from_search(album('Tres Lunas', 'Mike Oldfield'), res).group_id == 'y'
        res = {'release-groups': [group('x', 'Tr3s Lunas', '2002-06-17', artist='Mike Oldfield')]}
        assert py.from_search(album('Tres Lunas', 'Mike Oldfield'), res).group_id == 'x'

    def test_other_artists_do_not_count(self):
        res = {'release-groups': [group('x', 'Greatest Hits', '1981', artist='Queen')]}
        assert py.from_search(album('Greatest Hits', 'Peter Gabriel'), res) is None


PLAN_ROW = {
    'apply': 'yes',
    'original_date': '1985',
    'current_year': 1986,
    'method': 'discid',
    'album_artist': 'Bruce Springsteen & The E Street Band',
    'album': 'Live 1975-85',
    'files': 40,
    'release_group': '6b56d7c1-b1c0-43fb-ba21-1a0b5004ce3e',
    'note': 'tab\tfree "quotes"',
}


class TestPlan:
    def test_round_trip(self, tmp_path):
        path = tmp_path / 'sub' / 'plan.tsv'
        py.write_plan(path, [PLAN_ROW])
        assert path.read_text().startswith('# Platter')
        (row,) = py.read_plan(path)
        assert row['album_artist'] == 'Bruce Springsteen & The E Street Band'
        assert row['note'] == 'tab\tfree "quotes"'
        py.write_plan(path, [{**row, 'note': 'line\n# break'}, row])
        assert [r['note'] for r in py.read_plan(path)] == ['line\n# break', row['note']]

    def test_validation(self, tmp_path):
        path = tmp_path / 'plan.tsv'
        py.write_plan(path, [PLAN_ROW])
        (row,) = py.read_plan(path)
        assert py.validate_row(row) is None
        assert 'original_date' in py.validate_row({**row, 'original_date': '85'})
        assert 'release_group' in py.validate_row({**row, 'release_group': 'nope'})
        assert py.validate_row({**row, 'release_group': ''}) is None


# ---------------------------------------------------------------- writing


def make_flac(path, seconds=0.5):
    """A FLAC laid out like the Windows Media Player rips: tags, no padding."""
    rng = np.random.default_rng(1)
    samples = rng.integers(-20000, 20000, size=(int(44100 * seconds), 2), dtype=np.int16)
    soundfile.write(path, samples, 44100, format='FLAC', subtype='PCM_16')
    f = mutagen.flac.FLAC(path)
    f.clear()
    f['ALBUM'] = 'Live 1975-85 [Disc 2]'
    f['ALBUMARTIST'] = 'Bruce Springsteen'
    f['YEAR'] = '1986'
    f['WM/MCDI'] = '3+96+1000+2000+9000'
    f.save(padding=lambda info: 0)
    assert sum(b.length for b in mutagen.flac.FLAC(path).metadata_blocks if isinstance(b, mutagen.flac.Padding)) == 0
    return samples


def box(kind, *parts):
    body = b''.join(parts)
    return struct.pack('>I', len(body) + 8) + kind + body


def make_m4a(path, audio=b'\x21' * 4096):
    """A minimal iTunes-style M4A: tags in moov, audio in mdat, one chunk offset to keep right."""

    def data(text):
        return box(b'data', struct.pack('>II', 1, 0), text.encode())

    ilst = box(
        b'ilst',
        box('©alb'.encode('latin-1'), data('Born in the U.S.A.')),
        box(b'aART', data('Bruce Springsteen')),
        box('©day'.encode('latin-1'), data('1984-06-04T07:00:00Z')),
    )
    meta = box(b'meta', b'\0\0\0\0', box(b'hdlr', b'\0' * 8 + b'mdirappl' + b'\0' * 9), ilst)
    mvhd = box(b'mvhd', struct.pack('>IIIII', 0, 0, 0, 44100, 44100 * 2) + b'\0' * 80)
    mdhd = box(b'mdhd', struct.pack('>IIIIIHH', 0, 0, 0, 44100, 44100 * 2, 0, 0))
    hdlr = box(b'hdlr', b'\0' * 8 + b'soun' + b'\0' * 13)
    esds = box(
        b'esds',
        b'\0' * 4 + bytes([3, 25, 0, 1, 0, 4, 17, 0x40, 0x15]) + b'\0' * 11 + bytes([5, 2, 0x12, 0x10, 6, 1, 2]),
    )
    mp4a = box(
        b'mp4a', b'\0' * 6 + struct.pack('>H', 1) + b'\0' * 8 + struct.pack('>HHHHI', 2, 16, 0, 0, 44100 << 16), esds
    )
    stsd = box(b'stsd', struct.pack('>II', 0, 1), mp4a)

    def build(chunk_offset):
        stco = box(b'stco', struct.pack('>III', 0, 1, chunk_offset))
        stbl = box(
            b'stbl',
            stsd,
            box(b'stts', struct.pack('>II', 0, 0)),
            box(b'stsc', struct.pack('>II', 0, 0)),
            box(b'stsz', struct.pack('>III', 0, 0, 0)),
            stco,
        )
        trak = box(
            b'trak', box(b'tkhd', b'\0' * 84), box(b'mdia', mdhd, hdlr, box(b'minf', box(b'smhd', b'\0' * 8), stbl))
        )
        return box(b'ftyp', b'M4A ' + b'\0\0\0\0' + b'M4A mp42isom') + box(b'moov', mvhd, trak, box(b'udta', meta))

    head = build(0)
    head = build(len(head) + 8)  # the chunk starts right after the mdat header
    path.write_bytes(head + box(b'mdat', audio))


def chunk_offset(path):
    b = path.read_bytes()
    i = b.index(b'stco')
    return struct.unpack('>I', b[i + 12 : i + 16])[0], b


def listing(folder):
    return sorted(p.name for p in folder.iterdir())


TAGS = {'ORIGINALDATE': '1986-11-10', 'MUSICBRAINZ_RELEASEGROUPID': '6b56d7c1-b1c0-43fb-ba21-1a0b5004ce3e'}


@pytest.fixture
def work(tmp_path):
    """The local folder rewrite() copies files to."""
    work = tmp_path / 'work'
    work.mkdir()
    return work


class TestRewrite:
    def test_flac_without_padding_gets_the_tags_and_keeps_its_audio_and_other_tags(self, tmp_path, work):
        path = tmp_path / '01 Thunder Road.flac'
        samples = make_flac(path)
        audio = py.audio_digest(path)
        assert py.rewrite(path, 'flac', TAGS, work) == ['ORIGINALDATE', 'MUSICBRAINZ_RELEASEGROUPID']
        f = mutagen.flac.FLAC(path)
        assert f['ORIGINALDATE'] == ['1986-11-10']
        assert f['YEAR'] == ['1986']
        assert f['WM/MCDI'] == ['3+96+1000+2000+9000']
        assert py.audio_digest(path) == audio
        back, _ = soundfile.read(path, dtype='int16', always_2d=True)
        np.testing.assert_array_equal(back, samples)
        assert listing(tmp_path) == ['01 Thunder Road.flac', 'work'], 'no temp files left'
        assert listing(work) == []

    def test_a_second_run_changes_nothing(self, tmp_path, work):
        path = tmp_path / 'a.flac'
        make_flac(path)
        py.rewrite(path, 'flac', TAGS, work)
        before = path.stat().st_mtime_ns
        assert py.rewrite(path, 'flac', TAGS, work) == []
        assert path.stat().st_mtime_ns == before

    def test_existing_tags_are_never_overwritten(self, tmp_path, work):
        path = tmp_path / 'a.flac'
        make_flac(path)
        f = mutagen.flac.FLAC(path)
        f['ORIGINALDATE'] = '1975'
        f.save()
        assert py.rewrite(path, 'flac', TAGS, work) == ['MUSICBRAINZ_RELEASEGROUPID']
        assert mutagen.flac.FLAC(path)['ORIGINALDATE'] == ['1975']

    def test_m4a_gets_itunes_freeform_items_and_its_chunk_offsets_follow_the_audio(self, tmp_path, work):
        path = tmp_path / 'a.m4a'
        make_m4a(path)
        offset, b = chunk_offset(path)
        assert b[offset : offset + 4] == b'\x21' * 4
        audio = py.audio_digest(path)
        assert py.rewrite(path, 'm4a', TAGS, work) == ['ORIGINALDATE', 'MUSICBRAINZ_RELEASEGROUPID']
        m = mutagen.mp4.MP4(path)
        assert bytes(m['----:com.apple.iTunes:ORIGINALDATE'][0]) == b'1986-11-10'
        assert (
            bytes(m['----:com.apple.iTunes:MusicBrainz Release Group Id'][0]) == b'6b56d7c1-b1c0-43fb-ba21-1a0b5004ce3e'
        )
        assert m['©alb'] == ['Born in the U.S.A.']
        assert py.audio_digest(path) == audio
        offset, b = chunk_offset(path)
        assert b[offset : offset + 4096] == b'\x21' * 4096, 'the chunk offset still points at the audio'
        assert py.read_file(path).original_date == '1986-11-10'

    def test_a_file_changed_meanwhile_is_left_alone(self, tmp_path, work, monkeypatch):
        path = tmp_path / 'a.flac'
        make_flac(path)
        real_add = py.add_tags

        def add_and_touch(*args):
            os.utime(path, ns=(1, 1))  # someone else writes the original during our work
            return real_add(*args)

        monkeypatch.setattr(py, 'add_tags', add_and_touch)
        with pytest.raises(py.WriteError, match='changed by something else'):
            py.rewrite(path, 'flac', TAGS, work)
        assert 'ORIGINALDATE' not in mutagen.flac.FLAC(path)
        assert listing(tmp_path) == ['a.flac', 'work']

    def test_leftover_temp_files_are_cleaned_up_and_hidden_from_the_walk(self, tmp_path):
        music = tmp_path / 'm'
        (music / 'A').mkdir(parents=True)
        make_flac(music / 'A' / '01.flac')
        leftover = music / 'A' / ('.01.flac' + py.TEMP_SUFFIX)
        leftover.touch()
        assert [os.path.basename(p) for p in py.walk(music)] == ['01.flac']
        py.remove_leftovers(music, lambda msg: None)
        assert not leftover.exists()


class TestApply:
    def test_only_yes_rows_are_written(self, tmp_path, monkeypatch):
        music = tmp_path / 'Music'
        live = music / 'BS' / 'Live' / '01.flac'
        other = music / 'BS' / 'Other' / '01.flac'
        for path in (live, other):
            path.parent.mkdir(parents=True)
            make_flac(path)
        f = mutagen.flac.FLAC(other)
        f['ALBUM'] = 'Other'
        f['WM/MCDI'] = '2+96+1000+5000'
        f.save()
        plan = tmp_path / 'plan.tsv'
        row = {
            'original_date': '1986-11-10',
            'current_year': 1986,
            'method': 'discid',
            'album_artist': 'Bruce Springsteen',
            'files': 1,
            'release_group': '',
            'note': '',
        }
        py.write_plan(
            plan, [{**row, 'apply': 'yes', 'album': 'Live 1975-85'}, {**row, 'apply': 'check', 'album': 'Other'}]
        )
        monkeypatch.setattr(py, 'CACHE_ROOT', str(tmp_path / 'cache'))
        out = []
        py.cmd_apply(argparse.Namespace(plan=plan, dest=music, dry_run=False, limit=None), out.append)
        assert mutagen.flac.FLAC(live)['ORIGINALDATE'] == ['1986-11-10']
        assert 'MUSICBRAINZ_RELEASEGROUPID' not in mutagen.flac.FLAC(live)
        assert 'ORIGINALDATE' not in mutagen.flac.FLAC(other)
        assert any('still say "check"' in line for line in out)

    @pytest.fixture
    def two_songs(self, tmp_path, monkeypatch):
        """An album of two M4As and the arguments to write its date; returns (args, the files)."""
        music = tmp_path / 'Music'
        music.mkdir()
        songs = [music / '1.m4a', music / '2.m4a']
        for path in songs:
            make_m4a(path)
        plan = tmp_path / 'plan.tsv'
        row = {'apply': 'yes', 'original_date': '1984', 'album_artist': 'Bruce Springsteen'}
        py.write_plan(plan, [{**row, 'album': 'Born in the U.S.A.'}])
        monkeypatch.setattr(py, 'CACHE_ROOT', str(tmp_path / 'cache'))
        return argparse.Namespace(plan=plan, dest=music, dry_run=False, limit=None), songs

    def test_a_damaged_file_is_reported_and_the_others_are_written(self, two_songs):
        args, (damaged, good) = two_songs
        damaged.write_bytes(damaged.read_bytes()[:-100])  # cut short: the tags still read
        before = damaged.read_bytes()
        out = []
        with pytest.raises(SystemExit) as stopped:
            py.cmd_apply(args, out.append)
        assert stopped.value.code == 1
        assert py.read_file(good).original_date == '1984'
        assert damaged.read_bytes() == before
        assert any(str(damaged) in line and 'cut short' in line for line in out)
        assert any('1 file(s) tagged, 1 failed' in line for line in out)

    def test_a_vanished_drive_stops_it(self, two_songs, monkeypatch):
        args, _ = two_songs
        tried = []

        def unplugged(path, *rest):
            tried.append(path)
            args.dest.rename(args.dest.with_name('unplugged'))
            raise OSError(5, 'Input/output error')

        monkeypatch.setattr(py, 'rewrite', unplugged)
        with pytest.raises(SystemExit, match='unplugged'):
            py.cmd_apply(args, lambda msg: None)
        assert len(tried) == 1


class TestLookupAgain:
    """Lookup says to run it again after errors: that must not cost the user's edits."""

    @pytest.fixture
    def look(self, tmp_path, monkeypatch):
        """Runs lookup on albums A, B and C, MusicBrainz finding `found` (title -> Match)."""
        plan = tmp_path / 'plan.tsv'
        monkeypatch.setattr(py, 'scan', lambda *args: [info(f'{t}.flac', t) for t in 'ABC'])

        def look(**found):
            monkeypatch.setattr(py, 'lookup', lambda album, *args: found[album.title])
            args = argparse.Namespace(plan=str(plan), dest=str(tmp_path), refresh=False)
            py.cmd_lookup(args, lambda msg: None)
            return self.rows(plan)

        look.plan = plan
        return look

    @staticmethod
    def rows(plan):
        return {r['album']: (r['apply'], r['original_date'], r['release_group']) for r in py.read_plan(plan)}

    @staticmethod
    def edit(plan, **changes):
        rows = py.read_plan(plan)
        for r in rows:
            r.update(changes.get(r['album'], {}))
        py.write_plan(plan, rows)

    def test_edited_rows_are_kept_and_the_others_are_new(self, look):
        check = py.Match('search', 'check', '1984', 'g')
        look(A=check, B=check, C=py.Match('error', 'no'))
        self.edit(look.plan, A={'apply': 'Yes', 'original_date': '1983', 'release_group': ''})
        newer = py.Match('discid', 'yes', '1990', 'h')
        expected = {'A': ('yes', '1983', ''), 'B': ('yes', '1990', 'h'), 'C': ('yes', '1990', 'h')}
        assert look(A=check, B=newer, C=newer) == expected
        assert look(A=check, B=newer, C=newer) == expected, 'and kept the time after that'

    def test_a_plan_from_before_the_untouched_copy_is_kept_but_for_its_errors(self, look):
        check = py.Match('search', 'check', '1984', 'g')
        look(A=check, B=check, C=py.Match('error', 'no'))
        self.edit(look.plan, A={'apply': 'no'})
        os.remove(py.untouched_plan(look.plan))
        found = look(A=check, B=check, C=py.Match('discid', 'yes', '1990', 'h'))
        assert found == {'A': ('no', '1984', 'g'), 'B': ('check', '1984', 'g'), 'C': ('yes', '1990', 'h')}
