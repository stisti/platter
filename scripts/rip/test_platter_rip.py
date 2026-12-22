"""Tests for platter_rip's pure parts. Run: npm run test:rip"""

import http.server
import random
import re
import struct
import sys
import threading
import urllib.error

import numpy as np
import pytest

import platter_rip as pr
from conftest import KITARO_TOC
from helpers import Clock, FakeDrive, reference_checksums
from strategies import read_toc_response


class TestToc:
    def test_tracks(self, kitaro):
        assert len(kitaro.tracks) == 9
        assert kitaro.tracks[0] == (1, 33)
        assert kitaro.tracks[2] == (3, 37973)
        assert kitaro.leadout == 192483
        assert kitaro.span(8) == (163700, 192483)

    def test_musicbrainz_id(self, kitaro):
        # The ID MusicBrainz knows this disc by.
        assert kitaro.musicbrainz_id() == 'BUa_KzRqd.T8ns2TNwNV_owbDKI-'

    def test_musicbrainz_submit_url(self, kitaro):
        url = kitaro.musicbrainz_submit_url()
        assert url.startswith('https://musicbrainz.org/cdtoc/attach?')
        assert 'id=BUa_KzRqd.T8ns2TNwNV_owbDKI-' in url
        assert 'tracks=9' in url
        assert 'toc=1+9+192633+183+' in url  # lead-out and offsets + 150 frames

    def test_accuraterip_url(self, kitaro):
        # The database file AccurateRip serves for this disc.
        assert kitaro.accuraterip_url().startswith('http://www.accuraterip.com/accuraterip/')
        assert 'dBAR-009-' in kitaro.accuraterip_url()
        id1, _id2, cddb = kitaro.accuraterip_ids()
        assert id1 == sum(lba for _, lba in kitaro.tracks) + 192483
        assert cddb & 0xFF == 9

    def test_padding_after_the_lead_out_is_not_tracks(self, kitaro):
        toc = pr.parse_toc(KITARO_TOC.ljust(804, b'\0'))
        assert (toc.tracks, toc.leadout) == (kitaro.tracks, kitaro.leadout)

    def test_enhanced_cd(self):
        # Audio tracks 1-2, data track 3 in a second session.
        toc = pr.parse_toc(read_toc_response([(1, 0, 0), (2, 0, 20000), (3, 4, 60000), (0xAA, 4, 90000)]))
        assert toc.tracks == [(1, 0), (2, 20000)]
        assert toc.leadout == 60000 - 11400
        assert toc.data_tracks == [(3, 60000)]


class TestChecksum:
    @pytest.mark.parametrize('first, last', [(False, False), (True, False), (False, True), (True, True)])
    def test_matches_reference(self, first, last):
        rng = random.Random(1)
        samples = [rng.getrandbits(32) for _ in range(588 * 12 + 7)]
        arr = np.array(samples, dtype=np.uint32)
        assert pr.accuraterip_checksums(arr, first, last) == reference_checksums(samples, first, last)

    @pytest.mark.parametrize('offset', [-700, -6, 0, 6, 1000])
    def test_offset_search_matches_direct(self, offset):
        rng = np.random.default_rng(2)
        raw = rng.integers(0, 2**32, 588 * 40, dtype=np.uint64).astype(np.uint32)
        base, length = 588 * 5, 588 * 30
        v1, _ = pr.accuraterip_checksums(raw[base + offset : base + offset + length], False, False)
        assert offset in pr.find_offset_candidates(raw, base, length, {v1}, 1500)

    def test_parse_accuraterip(self):
        def pressing(crcs):
            return bytes([len(crcs)]) + b'\0' * 12 + b''.join(struct.pack('<BII', 5, c, 0) for c in crcs)

        pressings = pr.parse_accuraterip(pressing([1, 2]) + pressing([3, 4]))
        assert pressings == [[(5, 1), (5, 2)], [(5, 3), (5, 4)]]
        assert pr.accuraterip_match(pressings, 1, (4, 99)) == 5
        assert pr.accuraterip_match(pressings, 0, (2,)) == 0


THREE_TRACKS = pr.Toc([(1, 0), (2, 100), (3, 250)], 400)


def read_pcm(offset, track):
    """Track `track` of THREE_TRACKS read from a FakeDrive with this drive offset."""
    reader = pr.Reader(FakeDrive(400), THREE_TRACKS, offset)
    raw, window = reader.read_track(track)
    return np.frombuffer(reader.track_pcm(track, raw, window), '<u4')


class TestReader:
    @pytest.mark.parametrize('offset', [0, 6, -6, 667, -1164])
    def test_offset_correction(self, offset):
        start, end = THREE_TRACKS.span(1)
        expected = np.arange(start * 588 + offset, end * 588 + offset) + 1
        np.testing.assert_array_equal(read_pcm(offset, 1), expected)

    def test_zeros_beyond_the_end_of_the_disc(self):
        pcm = read_pcm(6, 2)  # last track, positive offset
        assert len(pcm) == 150 * 588
        assert (pcm[-6:] == 0).all()
        assert pcm[-7] == 400 * 588

    def test_zeros_before_the_start_of_the_disc(self):
        pcm = read_pcm(-6, 0)  # first track, negative offset
        assert (pcm[:6] == 0).all()
        assert pcm[6] == 1


class TestNaming:
    @pytest.mark.parametrize(
        'name, safe',
        [
            ('AC/DC: Live?', 'AC_DC_ Live_'),
            ('Trailing dots...', 'Trailing dots'),
            ('No-break space\xa0.', 'No-break space'),
            ('喜多郎', '喜多郎'),
            ('...And Justice for All', 'And Justice for All'),
            ('.38 Special', '38 Special'),
            (' . .hidden', 'hidden'),
            ('...', '_'),
        ],
    )
    def test_safe_name(self, name, safe):
        assert pr.safe_name(name) == safe

    def test_safe_name_is_short_enough_in_bytes(self):
        assert len(pr.safe_name('あ' * 100).encode()) <= 120

    def test_track_filename(self):
        t = {'TRACKNUMBER': '3', 'TITLE': 'Sacred Journey'}
        assert pr.track_filename({}, t) == '03 Sacred Journey.flac'
        assert pr.track_filename({'DISCNUMBER': '2'}, t) == '2-03 Sacred Journey.flac'

    def test_release_metadata(self, kitaro):
        release = {
            'id': 'r1',
            'title': 'Album',
            'date': '1996',
            'artist-credit': [{'name': 'A', 'joinphrase': ' & '}, {'name': 'B'}],
            'media': [
                {
                    'position': 1,
                    'track-count': 9,
                    'discs': [{'id': kitaro.musicbrainz_id()}],
                    'tracks': [
                        {'id': f't{i}', 'title': f'Song {i}', 'recording': {'id': f'rec{i}'}} for i in range(1, 10)
                    ],
                }
            ],
        }
        album, tracks = pr.release_metadata(release, kitaro)
        assert album['ALBUMARTIST'] == 'A & B'
        assert 'DISCNUMBER' not in album
        assert tracks[4]['TITLE'] == 'Song 5'
        assert tracks[4]['ARTIST'] == 'A & B'
        assert tracks[4]['MUSICBRAINZ_TRACKID'] == 'rec5'


def two_disc_release(disc_ids):
    """Two 9-track discs; disc_ids[n] lists the disc IDs attached to disc n+1."""
    return {
        'id': 'r',
        'title': 'Set',
        'artist-credit': [{'name': 'A'}],
        'media': [
            {
                'position': n + 1,
                'track-count': 9,
                'discs': [{'id': d} for d in ids],
                'tracks': [{'title': f'D{n + 1} T{i}'} for i in range(1, 10)],
            }
            for n, ids in enumerate(disc_ids)
        ],
    }


class TestDiscChoice:
    def test_disc_id_wins(self, kitaro):
        choice = pr.find_medium(two_disc_release([[], [kitaro.musicbrainz_id()]]), kitaro)
        assert (choice.medium['position'], choice.guessed) == (2, False)

    def test_guess_is_flagged(self, kitaro):
        choice = pr.find_medium(two_disc_release([[], []]), kitaro)
        assert (choice.medium['position'], choice.guessed) == (1, True)

    def test_disc_option(self, kitaro):
        release = two_disc_release([[kitaro.musicbrainz_id()], []])
        album, tracks = pr.release_metadata(release, kitaro, disc=2)
        assert (album['DISCNUMBER'], album['DISCTOTAL']) == ('2', '2')
        assert tracks[0]['TITLE'] == 'D2 T1'
        assert pr.track_filename(album, tracks[0]) == '2-01 D2 T1.flac'
        with pytest.raises(SystemExit):
            pr.find_medium(release, kitaro, disc=3)

    def test_disc_option_without_musicbrainz(self, kitaro):
        album, _ = pr.fallback_metadata(kitaro, 'A', 'B', disc=2)
        assert album['DISCNUMBER'] == '2'


def staged(root, files):
    """A staging folder under `root` holding `files` (name -> bytes)."""
    staging = root / 'staging'
    staging.mkdir()
    for name, data in files.items():
        (staging / name).write_bytes(data)
    return staging


def listing(folder):
    return sorted(p.name for p in folder.iterdir())


class TestOutput:
    def test_flac_round_trip_and_tags(self, tmp_path):
        pcm = np.random.default_rng(3).integers(-32768, 32768, 588 * 75 * 2, dtype=np.int64).astype('<i2').tobytes()
        path = tmp_path / 't.flac'
        pr.encode_flac(pcm, {'TITLE': 'Fata Morgana', 'ARTIST': '喜多郎', 'TRACKNUMBER': '2', 'GENRE': ''}, path)
        back, rate = pr.soundfile.read(path, dtype='int16', always_2d=True)
        assert rate == 44100
        assert back.tobytes() == pcm
        tags = pr.mutagen.flac.FLAC(path)
        assert tags['ARTIST'] == ['喜多郎']
        assert tags['TRACKNUMBER'] == ['2']
        assert 'GENRE' not in tags  # empty values are left out

    def test_new_album_appears_whole(self, tmp_path):
        staging = staged(tmp_path, {'01 A.flac': b'one', 'cover.jpg': b'img'})
        folder = tmp_path / 'Music' / 'Artist' / 'Album'
        # Leftover of an interrupted copy is replaced.
        (folder.parent / '.Album.platter-rip').mkdir(parents=True)
        pr.install_album(staging, folder)
        assert listing(folder) == ['01 A.flac', 'cover.jpg']
        assert listing(folder.parent) == ['Album']
        assert not staging.exists()

    def test_adds_to_existing_folder(self, tmp_path):
        folder = tmp_path / 'Album'
        folder.mkdir()
        (folder / '01 A.flac').write_bytes(b'old')
        pr.install_album(staged(tmp_path, {'02 B.flac': b'two'}), folder)
        assert listing(folder) == ['01 A.flac', '02 B.flac']

    def test_never_overwrites(self, tmp_path):
        folder = tmp_path / 'Album'
        folder.mkdir()
        (folder / '01 A.flac').write_bytes(b'old')
        staging = staged(tmp_path, {'01 A.flac': b'new'})
        with pytest.raises(SystemExit, match='not overwriting'):
            pr.install_album(staging, folder)
        assert (folder / '01 A.flac').read_bytes() == b'old'
        assert staging.exists()  # the rip is kept


class TestInstallOnARemovableDrive:
    @pytest.mark.parametrize('new_album', [True, False])
    def test_the_rip_is_deleted_only_when_the_copy_is_on_the_drive(self, tmp_path, monkeypatch, new_album):
        folder = tmp_path / 'Music' / 'Artist' / 'Album'
        if not new_album:
            folder.mkdir(parents=True)
        staging = staged(tmp_path, {'01 A.flac': b'one', 'cover.jpg': b'img'})
        synced, at_deletion = set(), []
        real_fsync, real_rmtree = pr.os.fsync, pr.shutil.rmtree

        def fsync(fd):
            synced.add(pr.os.fstat(fd).st_ino)
            real_fsync(fd)

        def rmtree(path, **kwargs):
            if path == staging:
                at_deletion.append(set(synced))
            real_rmtree(path, **kwargs)

        monkeypatch.setattr(pr.os, 'fsync', fsync)
        monkeypatch.setattr(pr.shutil, 'rmtree', rmtree)
        pr.install_album(staging, folder)
        needed = [folder, *folder.iterdir()] + ([folder.parent, folder.parent.parent] if new_album else [])
        assert {p.stat().st_ino for p in needed} <= at_deletion[0]

    @pytest.mark.parametrize('step', ['copyfile', 'replace'])
    @pytest.mark.parametrize('new_album', [True, False])
    def test_a_failed_copy_leaves_nothing_and_can_be_done_again(self, tmp_path, monkeypatch, new_album, step):
        folder = tmp_path / 'Artist' / 'Album'
        folder.parent.mkdir()
        if not new_album:
            folder.mkdir()
            (folder / '1-01 A.flac').write_bytes(b'disc 1')
        disc_1 = [] if new_album else ['1-01 A.flac']
        staging = staged(tmp_path, {'2-01 B.flac': b'one', '2-02 C.flac': b'two'})
        module = {'copyfile': pr.shutil, 'replace': pr.os}[step]
        real = getattr(module, step)

        def full_drive(src, dst):
            if '2-02' in str(src):
                if step == 'copyfile':
                    pr.os.close(pr.os.open(dst, pr.os.O_CREAT | pr.os.O_WRONLY))  # it got as far as this
                raise OSError(28, 'No space left on device')
            return real(src, dst)

        with monkeypatch.context() as m:
            m.setattr(module, step, full_drive)
            with pytest.raises(OSError, match='No space'):
                pr.install_album(staging, folder)
        assert listing(folder.parent) == ([] if new_album else ['Album'])
        assert new_album or listing(folder) == disc_1
        assert listing(staging) == ['2-01 B.flac', '2-02 C.flac'], 'the rip is kept'
        pr.install_album(staging, folder)
        assert listing(folder) == [*disc_1, '2-01 B.flac', '2-02 C.flac']


class DamagedDrive(FakeDrive):
    """FakeDrive whose sectors in [bad_from, bad_to) read differently the first
    `noisy_reads` times each is read (forever if None). Every READ CD costs
    `cost` seconds on `clock`; sectors in `unreadable` fail."""

    def __init__(self, sectors, bad_from, bad_to, clock, noisy_reads=None, cost=0.1, unreadable=()):
        super().__init__(sectors)
        self.bad = range(bad_from, bad_to)
        self.clock, self.noisy_reads, self.cost = clock, noisy_reads, cost
        self.unreadable = set(unreadable)
        self.reads_of = {}
        self.calls = []
        self.rng = random.Random(7)

    def read_cd(self, lba, count):
        self.clock.now += self.cost
        self.calls.append((lba, count))
        if any(s in self.unreadable for s in range(lba, lba + count)):
            raise pr.ScsiError('read')
        out = bytearray(super().read_cd(lba, count))
        for s in range(lba, lba + count):
            if s in self.bad:
                n = self.reads_of[s] = self.reads_of.get(s, 0) + 1
                if self.noisy_reads is None or n <= self.noisy_reads:
                    k = (s - lba) * pr.SECTOR
                    out[k : k + 4] = self.rng.getrandbits(32).to_bytes(4, 'little')
        return bytes(out)

    def flushes(self):
        """How many times the cache was flushed (reads of the far end of the disc)."""
        return sum(1 for lba, _ in self.calls if lba == 4000)


TWO_TRACKS = pr.Toc([(1, 0), (2, 3000)], 6000)  # 40 s tracks


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def verify(clock, logs):
    """Reads and verifies the first track of TWO_TRACKS; returns the reader and the result."""

    def verify(drive, patience):
        reader = pr.Reader(drive, TWO_TRACKS, 0, patience=patience, clock=clock)
        raw, window = reader.read_track(0)
        return reader, reader.verify_track(0, raw, window, logs.append)

    return verify


@pytest.mark.usefixtures('sleeps')
class TestDamagedDisc:
    """A damaged disc must not keep the ripper busy for hours."""

    def test_one_cache_flush_per_round_not_per_chunk(self, clock, verify):
        # 20 chunks read differently twice, then the same: settled in the second round.
        drive = DamagedDrive(6000, 260, 780, clock, noisy_reads=2)
        _, v = verify(drive, patience=0)
        assert (v.differing, v.uncertain, v.gave_up) == (20, 0, False)
        assert drive.flushes() == 1 + 2  # one before the second read
        start, end = TWO_TRACKS.span(0)
        assert v.raw == FakeDrive(6000).read_cd(start, end - start)

    def test_gives_up_when_the_track_is_out_of_time(self, clock, verify, logs):
        # The whole track differs on every read, as on the Jarre disc.
        drive = DamagedDrive(6000, 0, 3000, clock, cost=0.2)
        _, v = verify(drive, patience=1)
        assert v.gave_up
        assert v.uncertain > 0
        budget = pr.MIN_TRACK_BUDGET  # the 40 s track gets the minimum
        assert clock.now < budget + 2  # stops within a read or two of it
        assert len(v.raw) == 3000 * pr.SECTOR
        assert any('out of time' in line for line in logs)

    def test_patience_zero_never_gives_up(self, clock, verify):
        drive = DamagedDrive(6000, 0, 3000, clock, cost=0.2)
        _, v = verify(drive, patience=0)
        assert not v.gave_up
        assert drive.flushes() == 1 + pr.REREAD_ROUNDS

    def test_unsettled_chunk_keeps_the_first_read_on_a_tie(self, clock, logs):
        drive = DamagedDrive(6000, 26, 52, clock)  # one chunk, always noisy
        reader = pr.Reader(drive, TWO_TRACKS, 0, patience=0, clock=clock)
        raw, window = reader.read_track(0)
        v = reader.verify_track(0, raw, window, logs.append)
        assert v.uncertain == 1
        assert v.raw[26 * pr.SECTOR : 52 * pr.SECTOR] == raw[26 * pr.SECTOR : 52 * pr.SECTOR]

    def test_no_second_read_when_the_first_used_up_the_time(self, clock, logs):
        drive = DamagedDrive(6000, 0, 0, clock, cost=10)  # very slow, not damaged
        reader = pr.Reader(drive, TWO_TRACKS, 0, patience=1, clock=clock)
        raw, window = reader.read_track(0)
        calls = len(drive.calls)
        v = reader.verify_track(0, raw, window, logs.append)
        assert v.gave_up
        assert len(drive.calls) == calls
        assert v.raw == raw

    def test_unreadable_chunk_out_of_time_is_not_read_sector_by_sector(self, clock):
        drive = DamagedDrive(6000, 0, 0, clock, unreadable={30})
        reader = pr.Reader(drive, TWO_TRACKS, 0, patience=1, clock=clock)
        reader.deadline = -1  # already out of time
        data = reader._read_chunk(26, 26)
        assert data == bytes(26 * pr.SECTOR)
        assert reader.unreadable == 26
        assert len(drive.calls) == 1

    def test_unreadable_chunk_in_time_loses_only_the_bad_sector(self, clock):
        drive = DamagedDrive(6000, 0, 0, clock, unreadable={30})
        reader = pr.Reader(drive, TWO_TRACKS, 0, patience=1, clock=clock)
        data = reader._read_chunk(26, 26)  # retried, then sector by sector
        assert reader.unreadable == 1
        assert len(drive.calls) == pr.CHUNK_ATTEMPTS + 26
        assert data[: 4 * pr.SECTOR] == FakeDrive(6000).read_cd(26, 4)


class CachingDrive(FakeDrive):
    """FakeDrive that answers from its cache of the last 900 sectors (2 MB) when it can,
    and misreads sector `bad` the first time it takes it from the disc."""

    def __init__(self, sectors, bad):
        super().__init__(sectors)
        self.bad = bad
        self.cache = {}

    def read_cd(self, lba, count):
        wanted = range(lba, lba + count)
        if not all(s in self.cache for s in wanted):
            for s in wanted:
                self.cache.pop(s, None)
                self.cache[s] = super().read_cd(s, 1)
            if self.bad in wanted:
                self.cache[self.bad] = b'\x55' * pr.SECTOR
                self.bad = None
            for s in list(self.cache)[:-900]:
                del self.cache[s]
        return b''.join(self.cache[s] for s in wanted)


@pytest.fixture
def drive_answering(monkeypatch):
    """A real Drive whose commands are answered by the given function (cdb, length) -> bytes."""

    def drive_answering(answer):
        drive = pr.Drive('/dev/null')
        monkeypatch.setattr(drive, 'command', answer)
        return drive

    return drive_answering


@pytest.mark.usefixtures('sleeps')
def test_a_read_that_comes_back_short_is_a_failed_read(drive_answering):
    disc = FakeDrive(400)

    def answer(cdb, length):
        lba, count = int.from_bytes(cdb[2:6], 'big'), int.from_bytes(cdb[6:9], 'big')
        data = disc.read_cd(lba, count)
        return data[: -pr.SECTOR] if lba == 26 and count > 1 else data

    drive = drive_answering(answer)
    with pytest.raises(pr.ScsiError, match='came back'):
        drive.read_cd(26, 26)
    reader = pr.Reader(drive, THREE_TRACKS, 0)
    raw, _ = reader.read_track(0)
    assert raw == disc.read_cd(0, 100)  # read sector by sector instead, nothing moved
    assert reader.unreadable == 0


class MoodyDrive(FakeDrive):
    """FakeDrive whose sector 30 fails in some reads of the track, given as a string: 'x' fails,
    '.' reads. Its last mood lasts. Reads far away (cache flushes) don't count."""

    def __init__(self, moods):
        super().__init__(6000)
        self.moods = list(moods)

    def read_cd(self, lba, count):
        if lba <= 30 < lba + count and self.moods[0] == 'x':
            raise pr.ScsiError('read')
        return super().read_cd(lba, count)


@pytest.mark.usefixtures('sleeps')
@pytest.mark.parametrize(
    'moods, uncertain',
    [
        ('x.x.', 0),  # the two failed reads are equal (zeros), but the good read stands against them
        ('x.x', 1),  # it never reads again: the one good read is kept, though not confirmed
        ('.x', 1),
        ('x..', 0),
    ],
)
def test_the_zeros_of_a_failed_read_never_win_over_a_good_read(monkeypatch, logs, moods, uncertain):
    drive = MoodyDrive(moods)
    reader = pr.Reader(drive, TWO_TRACKS, 0, patience=0)
    raw_sectors = reader.raw_sectors

    def next_mood_after(*args):
        data = raw_sectors(*args)
        drive.moods[: len(drive.moods) > 1] = []
        return data

    monkeypatch.setattr(reader, 'raw_sectors', next_mood_after)
    raw, window = reader.read_track(0)
    v = reader.verify_track(0, raw, window, logs.append)
    assert v.raw == FakeDrive(6000).read_cd(0, 3000)
    assert v.uncertain == uncertain


@pytest.mark.usefixtures('sleeps')
def test_a_sector_that_never_reads_does_not_cost_every_round(clock, logs):
    drive = DamagedDrive(6000, 40, 41, clock, noisy_reads=2, unreadable={30})
    reader = pr.Reader(drive, TWO_TRACKS, 0, patience=0, clock=clock)
    raw, window = reader.read_track(0)
    v = reader.verify_track(0, raw, window, logs.append)
    assert v.uncertain == 0
    assert drive.flushes() < pr.REREAD_ROUNDS


@pytest.mark.parametrize('track', [0, 1, 2])
def test_a_misread_of_a_short_track_is_not_confirmed_by_the_drive_cache(track, logs):
    toc = pr.Toc([(1, 0), (2, 400), (3, 5600)], 6000)  # 5 s, 69 s, 5 s
    start, end = toc.span(track)
    reader = pr.Reader(CachingDrive(6000, bad=start + 10), toc, 0, patience=0)
    raw, window = reader.read_track(track)
    v = reader.verify_track(track, raw, window, logs.append)
    assert (v.differing, v.uncertain) == (1, 0)
    assert v.raw == FakeDrive(6000).read_cd(start, end - start)


def http_error(code, retry_after=None):
    return urllib.error.HTTPError(
        'https://example', code, 'Busy', {'Retry-After': retry_after} if retry_after else {}, None
    )


def answers(*results):
    """A request function that raises or returns each of `results` in turn."""
    it = iter(results)

    def request(*args, **kwargs):
        r = next(it)
        if isinstance(r, Exception):
            raise r
        return r

    return request


def mb_release(toc, rid, this_disc=True):
    """A MusicBrainz release; this_disc=False: found by similar timings, not by disc ID."""
    ids = [toc.musicbrainz_id()] if this_disc else ['someOtherDisc-']
    return {'id': rid, 'media': [{'position': 1, 'discs': [{'id': d} for d in ids]}]}


@pytest.fixture
def find(kitaro, logs):
    """find_releases for the Kitaro disc, with MusicBrainz and GnuDB answering `mb` and
    `gnudb` (a list of releases, or an exception to raise). Returns what it found and
    how many of the two were asked."""

    def find(mb, gnudb, unknown_ok=False):
        calls = []

        def answering(result):
            def lookup(toc, log):
                calls.append(result)
                if isinstance(result, Exception):
                    raise result
                return result

            return lookup

        found = pr.find_releases(kitaro, logs.append, unknown_ok, answering(mb), answering(gnudb))
        return found, len(calls)

    return find


class TestLookup:
    """MusicBrainz busy: retry, then GnuDB, and never rip as "Unknown" by accident."""

    def test_user_agent_has_a_contact(self):
        # https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting: "Application/version ( contact )".
        assert re.fullmatch(r'PlatterCDRipper/\d+\.\d+\.\d+ \( https://\S+ \)', pr.USER_AGENT)

    def test_retries_while_busy_then_succeeds(self, sleeps, logs):
        request = answers(http_error(503), http_error(429, '40'), {'releases': [1]})
        assert pr._retrying('MusicBrainz', request, (5, 15, 30), logs.append) == {'releases': [1]}
        assert sleeps == [5, 40]  # Retry-After asked for longer
        assert 'HTTP 503' in logs[0]

    def test_unavailable_when_retries_run_out(self, sleeps, logs):
        request = answers(*[http_error(503)] * 3)
        with pytest.raises(pr.Unavailable):
            pr._retrying('MusicBrainz', request, (5, 15), logs.append)
        assert sleeps == [5, 15]

    def test_network_errors_are_retried(self, sleeps, logs):
        request = answers(urllib.error.URLError('no route'), 'ok')
        assert pr._retrying('X', request, (1,), logs.append) == 'ok'

    def test_other_http_errors_are_not_retried(self, sleeps, logs):
        with pytest.raises(urllib.error.HTTPError):
            pr._retrying('X', answers(http_error(403)), (1,), logs.append)

    def test_musicbrainz_lookup_of_an_unknown_disc(self, monkeypatch, kitaro, logs):
        monkeypatch.setattr(pr, 'musicbrainz', answers(http_error(404)))
        assert pr.lookup_releases(kitaro, logs.append) == []

    def test_musicbrainz_lookup_while_busy(self, monkeypatch, sleeps, kitaro, logs):
        monkeypatch.setattr(pr, 'musicbrainz', answers(*[http_error(503)] * 3))
        with pytest.raises(pr.Unavailable):
            pr.lookup_releases(kitaro, logs.append, waits=(1, 1))
        monkeypatch.setattr(pr, 'musicbrainz', answers(http_error(503), {'releases': ['r']}))
        assert pr.lookup_releases(kitaro, logs.append) == ['r']

    def test_musicbrainz_answer_is_used(self, find, kitaro):
        mb = [mb_release(kitaro, 'mb')]
        assert find(mb, ['gnu']) == (mb, 1)

    def test_similar_timings_are_marked_and_gnudb_is_asked(self, find, kitaro, logs):
        similar = mb_release(kitaro, 'fuzzy', this_disc=False)
        found, calls = find([similar], ['gnu'])
        assert calls == 2
        assert found == ['gnu', dict(similar, similar=True)]  # an exact entry first
        assert any('similar' in line for line in logs)
        found, _ = find([similar], [])
        assert found == [dict(similar, similar=True)]
        assert 'similar' not in similar  # the answer is not changed

    def test_pick_release(self, kitaro):
        exact = mb_release(kitaro, 'exact')
        fuzzy = dict(mb_release(kitaro, 'fuzzy', this_disc=False), similar=True)
        assert pr.pick_release([fuzzy, exact]) is exact
        assert pr.pick_release([fuzzy]) is None  # similar timings are never used unasked
        assert pr.pick_release([fuzzy], '1') is fuzzy
        assert pr.pick_release([exact, fuzzy], 'fuzzy') is fuzzy

    @pytest.mark.parametrize('choice', ['3', 'nope'])
    def test_pick_release_refuses_a_choice_that_is_not_there(self, kitaro, choice):
        releases = [mb_release(kitaro, 'exact'), dict(mb_release(kitaro, 'fuzzy', False), similar=True)]
        with pytest.raises(SystemExit):
            pr.pick_release(releases, choice)

    def test_own_tags_win_over_any_release(self, kitaro):
        assert pr.pick_release([mb_release(kitaro, 'exact')], own_tags=True) is None
        with pytest.raises(SystemExit, match='not both'):  # refused before the drive is touched
            pr.main(['--release', '1', '--artist', 'A', '--album', 'B'])

    def test_gnudb_when_musicbrainz_is_down(self, find, logs):
        found, _ = find(pr.Unavailable('HTTP 503'), ['gnu'])
        assert found == ['gnu']
        assert any('no cover art' in line for line in logs)

    def test_gnudb_when_musicbrainz_does_not_know_the_disc(self, find):
        assert find([], ['gnu']) == (['gnu'], 2)

    @pytest.mark.parametrize('gnudb', [[], pr.Unavailable('HTTP 503')], ids=['unknown', 'down'])
    def test_does_not_rip_unknown_when_musicbrainz_is_down(self, find, gnudb):
        with pytest.raises(SystemExit, match='Not ripping'):
            find(pr.Unavailable('HTTP 503'), gnudb)

    def test_artist_and_album_given_rips_anyway(self, find):
        assert find(pr.Unavailable('HTTP 503'), [], unknown_ok=True) == ([], 2)

    @pytest.mark.parametrize('gnudb', [[], pr.Unavailable('down')], ids=['unknown', 'down'])
    def test_unknown_disc_is_still_ripped_when_musicbrainz_answered(self, find, gnudb):
        assert find([], gnudb) == ([], 2)


def xmcd_entry(dtitle, titles, **extra):
    """GnuDB's answer to `cddb read`, as lines."""
    lines = [
        "210 newage 7a0a6f09 CD database entry follows (until terminating `.')",
        '# xmcd',
        '#',
        'DISCID=7a0a6f09',
        f'DTITLE={dtitle}',
    ]
    lines += [f'{k}={v}' for k, v in extra.items()]
    lines += [f'TTITLE{i}={t}' for i, t in enumerate(titles)]
    return lines + ['EXTD=', '.']


class TestGnuDB:
    def test_query_command(self, kitaro):
        parts = pr.cddb_query_command(kitaro).split()
        assert parts[:4] == ['cddb', 'query', f'{kitaro.cddb_id():08x}', '9']
        assert parts[4] == '183'  # 33 + 150
        assert int(parts[-1]) == (kitaro.leadout + 150) // 75

    def test_parse_query(self):
        assert pr.parse_cddb_query(['200 newage 7a0a6f09 Kitaro / Tunhuang']) == (
            [('newage', '7a0a6f09', 'Kitaro / Tunhuang')],
            [],
        )
        lines = [
            "210 Found exact matches, list follows (until terminating `.')",
            'newage 7a0a6f09 Kitaro / Tunhuang',
            'misc 7a0a6f09 Kitaro / Tun Huang',
            '.',
        ]
        exact, inexact = pr.parse_cddb_query(lines)
        assert [m[0] for m in exact] == ['newage', 'misc']
        assert inexact == []
        exact, inexact = pr.parse_cddb_query(['211 close matches', 'rock 12345678 X / Y', '.'])
        assert (exact, len(inexact)) == ([], 1)
        assert pr.parse_cddb_query(['202 No match found']) == ([], [])
        with pytest.raises(pr.Unavailable):
            pr.parse_cddb_query(['403 Database entry is corrupt'])

    def test_xmcd_to_tags(self, kitaro):
        titles = ['Silk Road', 'Fata Morgana', 'Dunhuang / Mogao'] + [f'Song {i}' for i in range(4, 10)]
        lines = xmcd_entry('Kitaro / Tunhuang', titles, DYEAR='1996', DGENRE='New Age')
        lines.insert(-2, 'TTITLE8=, continued')  # a long title goes on the next line
        entry = pr.parse_xmcd(lines)
        assert entry['TTITLE8'] == 'Song 9, continued'
        release = pr.xmcd_release(entry, 'newage', '7a0a6f09', kitaro)
        album, tracks = pr.release_metadata(release, kitaro)
        assert (album['ALBUMARTIST'], album['ALBUM']) == ('Kitaro', 'Tunhuang')
        assert (album['DATE'], album['GENRE']) == ('1996', 'New Age')
        assert album['MUSICBRAINZ_ALBUMID'] == ''  # not a MusicBrainz release
        assert tracks[2]['TITLE'] == 'Dunhuang / Mogao'  # not split: one artist
        assert tracks[2]['ARTIST'] == 'Kitaro'
        assert release['id'] == 'gnudb:newage/7a0a6f09'

    def test_various_artists_titles_are_split(self, kitaro):
        entry = pr.parse_xmcd(xmcd_entry('Various / Sampler', [f'Artist {i} / Song {i}' for i in range(9)]))
        _, tracks = pr.release_metadata(pr.xmcd_release(entry, 'misc', 'x', kitaro), kitaro)
        assert (tracks[3]['ARTIST'], tracks[3]['TITLE']) == ('Artist 3', 'Song 3')

    def test_hello_from_an_email_address(self):
        assert pr.gnudb_hello({'gnudb_email': 'me@example.org'}) == f'me example.org {pr.GNUDB_CLIENT}'

    @pytest.mark.parametrize('config', [{}, {'gnudb_email': ''}, {'gnudb_email': 'me'}, {'gnudb_email': 'a b@c'}])
    def test_no_hello_without_a_usable_email_address(self, config):
        assert pr.gnudb_hello(config) is None

    def test_no_lookup_without_a_hello(self, kitaro):
        with pytest.raises(pr.Unavailable, match='gnudb_email'):
            pr.lookup_gnudb(kitaro, hello=None)

    @pytest.mark.parametrize('parse', [pr.parse_cddb_query, pr.parse_xmcd])
    def test_refusal_dressed_as_a_match(self, parse):
        # What GnuDB really answers to a hello it does not accept, to `cddb query`
        # and `cddb read` alike (2026-11-21).
        lines = [
            "210 Found exact matches, list follows (until terminating `.')",
            (
                'data 3509526 500 Unknown application / developer email for platter-rip 1.0 '
                'see https://gnudb.org/howtognudb.php'
            ),
            '.',
        ]
        with pytest.raises(pr.Unavailable, match='Unknown application'):
            parse(lines)

    def test_read_without_an_entry_is_not_a_disc(self):
        with pytest.raises(pr.Unavailable):
            pr.parse_xmcd(["210 Found exact matches, list follows (until terminating `.')", '.'])

    def test_titles_that_look_like_codes_are_not_refusals(self):
        entry = pr.parse_xmcd(xmcd_entry('Band / 500 Miles', ['Song 500 Miles away', '404 Not Found']))
        assert entry['TTITLE1'] == '404 Not Found'
        assert pr.parse_cddb_query(['210 Found', 'rock 12345678 The 500 / Best of', '.'])[0] == [
            ('rock', '12345678', 'The 500 / Best of')
        ]
        assert pr.parse_cddb_query(['210 Found', 'rock 4e0b2a0c 400 Blows / Black Rabbit', '.'])[0] == [
            ('rock', '4e0b2a0c', '400 Blows / Black Rabbit')
        ]

    def test_only_a_newline_ends_a_line(self, monkeypatch):
        # U+0085 is what Windows-1252's "…" becomes when read as Latin-1.
        answer = '210 rock 7a0a6f09 entry follows\r\nDTITLE=A / B\r\nTTITLE0=Wait\x85 for it\r\n.\r\n'
        monkeypatch.setattr(pr, 'http_get', lambda *args, **kwargs: answer.encode())
        lines = pr.cddb('cddb read rock 7a0a6f09', 'hello')
        assert pr.parse_xmcd(lines)['TTITLE0'] == 'Wait\x85 for it'

    def test_client_name_is_descriptive(self):
        # https://gnudb.org/howtognudb.php: long descriptive name, "v" + version.
        assert re.fullmatch(r'PlatterCDRipper v\d+\.\d+\.\d+', pr.GNUDB_CLIENT)

    def test_escapes(self):
        entry = pr.parse_xmcd(xmcd_entry('A / B', [], EXTD='line1\\nline2 back\\\\slash'))
        assert entry['EXTD'] == 'line1\nline2 back\\slash'


MUSIC = '/mnt/shared/removable/tera/Music'
FOLDER = MUSIC + "/Guns N' Roses/Use Your Illusion I"


class TestBackup:
    def test_which_command(self):
        config = {'backup_command': 'rclone copy %s remote:'}
        assert pr.chosen_backup(config) == 'rclone copy %s remote:'
        assert pr.chosen_backup(config, 'other %s') == 'other %s'  # --backup wins
        assert pr.chosen_backup(config, off=True) is None  # --no-backup
        assert pr.chosen_backup(config, 'other %s', off=True) is None

    @pytest.mark.parametrize('config', [{}, {'backup_command': ''}, {'backup_command': '  '}, {'backup_command': None}])
    def test_no_command_configured(self, config):
        assert pr.chosen_backup(config) is None

    def test_placeholders_become_single_arguments(self):
        argv = pr.backup_argv('rclone copy %s onedrive:Musiikki/%r --progress', FOLDER, MUSIC)
        assert argv == ['rclone', 'copy', FOLDER, "onedrive:Musiikki/Guns N' Roses/Use Your Illusion I", '--progress']

    def test_quotes_and_percent_signs(self):
        argv = pr.backup_argv('"my backup" --tag=%%s --name="x %r" 50% %d', FOLDER, MUSIC + '/')
        assert argv == ['my backup', '--tag=%s', "--name=x Guns N' Roses/Use Your Illusion I", '50%', '%d']

    @pytest.mark.parametrize('command', ['rclone copy "%s', '   '])
    def test_unreadable_command(self, command):
        with pytest.raises(SystemExit):
            pr.backup_argv(command, FOLDER, MUSIC)

    def test_run(self, logs):
        assert pr.run_backup([sys.executable, '-c', 'pass'], logs.append)
        assert logs[-1] == 'Backup done.'

    def test_run_fails(self, logs):
        assert not pr.run_backup([sys.executable, '-c', 'raise SystemExit(3)'], logs.append)
        assert 'exit status 3' in logs[-1]

    def test_run_without_the_command(self, logs):
        assert not pr.run_backup(['/no/such/backup-tool', 'x'], logs.append)
        assert 'FAILED' in logs[-1]
        assert '/no/such/backup-tool x' in logs[-1]  # how to retry

    def test_backup_and_no_backup_are_exclusive(self, capsys):
        with pytest.raises(SystemExit):
            pr.main(['--backup', 'true', '--no-backup'])
        assert 'not allowed with' in capsys.readouterr().err


@pytest.fixture
def config_file(tmp_path, monkeypatch):
    path = tmp_path / 'platter-rip.json'
    monkeypatch.setattr(pr, 'CONFIG_PATH', str(path))
    return path


class TestConfig:
    def test_no_file_is_an_empty_config(self, config_file):
        assert pr.load_config() == {}

    def test_saved_settings_are_loaded(self, config_file):
        pr.save_config({'backup_command': 'x', 'offsets': {'drive': 6}})
        assert pr.load_config() == {'backup_command': 'x', 'offsets': {'drive': 6}}

    @pytest.mark.parametrize('text', ['{"backup_command": "x",}', '', '[]'])
    def test_a_file_that_does_not_parse_stops_the_ripper_and_is_kept(self, config_file, text):
        config_file.write_text(text)
        with pytest.raises(SystemExit, match='Cannot read'):
            pr.main(['--info'])
        assert config_file.read_text() == text


class TestCover:
    @pytest.mark.parametrize(
        'problem',
        [urllib.error.URLError('no route'), TimeoutError('timed out'), ConnectionResetError(), http_error(503)],
    )
    def test_a_cover_that_cannot_be_fetched_is_left_out(self, monkeypatch, problem):
        monkeypatch.setattr(pr, 'http_get', answers(problem))
        assert pr.fetch_cover('r') is None

    def test_a_smaller_cover_when_the_large_one_is_missing(self, monkeypatch):
        monkeypatch.setattr(pr, 'http_get', answers(http_error(404), b'img'))
        assert pr.fetch_cover('r') == b'img'


@pytest.fixture
def insert(monkeypatch, config_file):
    """Puts a disc in the (fake) drive; returns the drive. Both databases know nothing
    unless a test says otherwise; nothing here may reach the network."""

    def insert(toc, drive=None):
        drive = drive or FakeDrive(toc.leadout)
        for name in ('wait_ready', 'set_max_speed', 'eject', 'close'):
            setattr(drive, name, lambda: None)
        drive.read_toc = lambda: toc
        monkeypatch.setattr(pr, 'open_drive', lambda path: drive)
        return drive

    def no_network(url, accept=None):
        raise AssertionError(f'asked for {url}')

    monkeypatch.setattr(pr, 'http_get', no_network)
    monkeypatch.setattr(pr, 'find_drives', lambda: [('/dev/bsg/fake', 'Fake Drive')])
    monkeypatch.setattr(pr, 'fetch_accuraterip', lambda toc: [])
    monkeypatch.setattr(pr, 'find_releases', lambda *args, **kwargs: [])
    return insert


class TestAccurateRipAnswer:
    @pytest.mark.parametrize(
        'data', [b'<html><body>Please log in to the hotel network</body></html>', b'\x09' + bytes(30)]
    )
    def test_an_answer_that_is_no_dbar_file_does_not_stop_the_ripper(self, monkeypatch, insert, capsys, data):
        with pytest.raises(ValueError, match='not a complete'):
            pr.parse_accuraterip(data)
        insert(THREE_TRACKS)
        monkeypatch.setattr(pr, 'fetch_accuraterip', lambda toc: pr.parse_accuraterip(data))
        assert pr.main(['--info', '--offset', '0']) == 0
        assert 'AccurateRip lookup failed' in capsys.readouterr().out


class TestHttp:
    @pytest.fixture
    def cut_short(self, monkeypatch):
        """URL of a server that closes the connection in the middle of its answer."""

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header('Content-Length', '100')
                self.end_headers()
                self.wfile.write(b'{"releases":')

            def log_message(self, *args):
                pass

        monkeypatch.setenv('no_proxy', '*')
        with http.server.HTTPServer(('127.0.0.1', 0), Handler) as server:
            threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True).start()
            yield f'http://127.0.0.1:{server.server_port}/'
            server.shutdown()

    def test_an_answer_cut_short_is_a_network_error_and_retried(self, cut_short, sleeps, logs):
        with pytest.raises(urllib.error.URLError):
            pr.http_get(cut_short)
        with pytest.raises(pr.Unavailable, match='IncompleteRead'):
            pr._retrying('MusicBrainz', lambda: pr.http_get(cut_short), (5,), logs.append)
        assert sleeps == [5]


def pressings_at(toc, confidences):
    """AccurateRip's pressings of a FakeDrive disc, for its middle track: {offset it matches at: confidence}."""
    pressings = []
    for offset, conf in confidences.items():
        reader = pr.Reader(FakeDrive(toc.leadout), toc, offset)
        raw, window = reader.read_track(1)
        v1, _ = pr.accuraterip_checksums(reader.track_pcm(1, raw, window), False, False)
        pressings.append([(0, 0), (conf, v1), (0, 0)])
    return pressings


class TestReadOffset:
    """The user's drive is off by +6; the common pressing of the first album is cut 667 samples later."""

    ALBUM_1 = THREE_TRACKS, {6: 10, 673: 200}
    ALBUM_2 = pr.Toc([(1, 0), (2, 90), (3, 250)], 500), {-24: 80, 6: 50}

    def test_every_pressing_that_matches_is_found(self, logs):
        toc, confidences = self.ALBUM_1
        reader = pr.Reader(FakeDrive(toc.leadout), toc, 0)
        assert pr.detect_offsets(reader, toc, pressings_at(toc, confidences), logs.append) == confidences
        assert pr.detect_offsets(reader, toc, [], logs.append) == {}

    def test_one_disc_does_not_settle_it_however_popular_the_pressing(self):
        config = {}
        assert pr.learn_offset(config, 'D', 'disc 1', {6: 10, 673: 200}) == (673, False)
        assert pr.learn_offset(config, 'D', 'disc 1', {6: 10, 673: 200}) == (673, False), 'the same disc again'
        assert pr.learn_offset(config, 'D', 'disc 2', {}) == (673, False), 'a disc that cannot tell'
        assert config['offsets'] == {}

    def test_two_discs_that_agree_on_two_offsets_do_not_settle_it(self):
        config = {}
        pr.learn_offset(config, 'D', 'disc 1', {6: 10, 673: 200})
        assert not pr.learn_offset(config, 'D', 'disc 2', {6: 10, 673: 200})[1]
        assert pr.learn_offset(config, 'D', 'disc 3', {6: 1}) == (6, True)

    def test_unknown_without_any_match(self):
        assert pr.learn_offset({}, 'D', 'disc', {}) == (None, False)

    def test_a_settled_offset_is_confirmed_or_outvoted(self):
        config = {'offsets': {'D': 673}}
        assert pr.learn_offset(config, 'D', 'disc 1', {673: 1, 6: 100}) == (673, True)
        pr.learn_offset(config, 'D', 'disc 2', {6: 10})
        assert config['offsets'] == {'D': 673}
        assert pr.learn_offset(config, 'D', 'disc 3', {6: 10}) == (6, True)
        assert config == {'offsets': {'D': 6}, 'offset_matches': {}}

    def test_the_second_album_settles_it_and_other_settings_stay(self, monkeypatch, insert, config_file):
        pr.save_config({'backup_command': 'x'})
        for toc, confidences in (self.ALBUM_1, self.ALBUM_2):
            assert 'offsets' not in pr.load_config() or pr.load_config()['offsets'] == {}
            insert(toc)
            pressings = pressings_at(toc, confidences)
            monkeypatch.setattr(pr, 'fetch_accuraterip', lambda toc, found=pressings: found)
            assert pr.main(['--info']) == 0
        assert pr.load_config() == {'backup_command': 'x', 'offsets': {'Fake Drive': 6}, 'offset_matches': {}}

    def test_find_offset_does_not_ask_what_album_it_is(self, monkeypatch, insert, capsys):
        def lookup(*args, **kwargs):
            raise SystemExit('Not ripping: MusicBrainz is unavailable')

        toc, confidences = self.ALBUM_2
        insert(toc)
        pressings = pressings_at(toc, confidences)
        monkeypatch.setattr(pr, 'fetch_accuraterip', lambda toc: pressings)
        monkeypatch.setattr(pr, 'find_releases', lookup)
        assert pr.main(['--find-offset']) == 0
        assert 'Read offset: -24' in capsys.readouterr().out

    def test_find_offset_with_a_disc_that_cannot_tell(self, insert):
        insert(THREE_TRACKS)
        with pytest.raises(SystemExit, match='Could not find the offset'):
            pr.main(['--find-offset'])


class TestReleaseOption:
    @pytest.mark.parametrize('choice', ['1', 'c0b9e0a5-1b0f-4d8a-9d3c-0f6f2f0a8f11'])
    def test_it_is_refused_when_no_release_was_found(self, insert, tmp_path, choice):
        insert(THREE_TRACKS)
        with pytest.raises(SystemExit, match=f'--release {choice}: no releases were found'):
            pr.main(['--dest', str(tmp_path), '--offset', '0', '--release', choice])

    def test_without_it_an_unknown_disc_is_still_looked_at(self, insert):
        insert(THREE_TRACKS)
        assert pr.main(['--info', '--offset', '0']) == 0


class TestWholeRip:
    def test_a_disc_ends_up_in_the_music_folder(self, monkeypatch, insert, tmp_path):
        insert(THREE_TRACKS)
        music = tmp_path / 'Music'
        music.mkdir()
        monkeypatch.setattr(pr, 'STAGING_ROOT', str(tmp_path / 'cache'))
        argv = ['--dest', str(music), '--offset', '0', '--artist', '.38 Special', '--album', '...Live']
        assert pr.main(argv) == 0
        album = music / '38 Special' / 'Live'
        assert listing(album) == ['01 Track 1.flac', '02 Track 2.flac', '03 Track 3.flac']
        assert pr.mutagen.flac.FLAC(album / '01 Track 1.flac')['ALBUM'] == ['...Live']
        pcm, _ = pr.soundfile.read(album / '02 Track 2.flac', dtype='int16', always_2d=True)
        assert pcm.tobytes() == FakeDrive(400).read_cd(100, 150)
