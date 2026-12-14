"""Generators (Hypothesis strategies) of discs, shared by the ripper's and the
year tool's property tests: the Python side of test/helpers/arbitrary.mjs."""

import itertools
import struct

from hypothesis import strategies as st

import platter_rip as pr

AUDIO_CONTROLS = [0x0, 0x1, 0x2, 0x8, 0x9]  # bit 0x1: pre-emphasis; bit 0x4 clear: audio
DATA_CONTROLS = [0x4, 0x6]


@st.composite
def discs(draw, leading_data=st.booleans(), trailing_data=st.booleans()):  # noqa: B008  # strategies are immutable
    """(READ TOC entries [(number, control, lba)] with the lead-out last, the audio Toc they describe).

    Audio tracks, maybe after a data track 1 (a mixed-mode CD), maybe followed
    by a data session (an Enhanced CD: 11,400 sectors after the audio ends).
    """
    leading_data = draw(leading_data)
    trailing_data = draw(trailing_data)
    audio = draw(st.integers(1, 99 - leading_data - trailing_data))
    lengths = draw(st.lists(st.integers(1, 45000), min_size=leading_data + audio, max_size=leading_data + audio))
    starts = list(itertools.accumulate(lengths, initial=draw(st.integers(0, 100))))
    audio_end = starts.pop()  # the last "start" is where the audio ends
    entries = [
        (n, draw(st.sampled_from(DATA_CONTROLS if leading_data and n == 1 else AUDIO_CONTROLS)), lba)
        for n, lba in enumerate(starts, 1)
    ]
    disc_end = audio_end
    if trailing_data:
        entries.append((len(entries) + 1, draw(st.sampled_from(DATA_CONTROLS)), audio_end + 11400))
        disc_end = audio_end + 11400 + draw(st.integers(1, 45000))
    entries.append((0xAA, 0, disc_end))
    audio_tracks = [(n, c, lba) for n, c, lba in entries[:-1] if not c & 0x4]
    toc = pr.Toc(
        [(n, lba) for n, _, lba in audio_tracks], audio_end, preemphasis=[n for n, c, _ in audio_tracks if c & 0x1]
    )
    return entries, toc


def toc_of_lengths(lengths):
    """A disc of audio tracks of these lengths (in sectors), the first at sector 0."""
    starts = list(itertools.accumulate(lengths, initial=0))
    return pr.Toc(list(enumerate(starts[:-1], 1)), starts[-1])


def read_toc_response(entries):
    """What the drive answers to READ TOC format 0."""
    body = b''.join(struct.pack('>BBBBi', 0, 0x10 | control, number, 0, lba) for number, control, lba in entries)
    return struct.pack('>HBB', len(body) + 2, entries[0][0], entries[-2][0]) + body
