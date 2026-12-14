"""Fakes and reference implementations shared by the ripper and year tool tests."""

import numpy as np


def reference_checksums(samples, first, last):
    """AccurateRip v1/v2 written out the slow, obvious way."""
    n = len(samples)
    lo = 5 * 588 if first else 1
    hi = n - 5 * 588 if last else n
    v1 = v2 = 0
    for m in range(1, n + 1):
        if lo <= m <= hi:
            p = samples[m - 1] * m
            v1 = (v1 + (p & 0xFFFFFFFF)) & 0xFFFFFFFF
            v2 = (v2 + (p & 0xFFFFFFFF) + (p >> 32)) & 0xFFFFFFFF
    return v1, v2


class FakeDrive:
    """A disc whose sample number n holds the value n + 1."""

    def __init__(self, sectors):
        self.sectors = sectors

    def read_cd(self, lba, count):
        assert 0 <= lba and lba + count <= self.sectors
        first = lba * 588 + 1
        return np.arange(first, first + count * 588, dtype='<u4').tobytes()


class Clock:
    """A fake clock that a fake drive moves forward with every read."""

    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


def mcdi_of(toc):
    """The WM/MCDI string Windows Media Player would have written for `toc`."""
    values = [len(toc.tracks)] + [lba + 150 for _, lba in toc.tracks] + [toc.leadout + 150]
    return '+'.join(f'{v:X}' for v in values)
