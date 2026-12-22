// A stand-in for <audio> elements, so that Player can be tested in Node.
// Playing works at once; nothing advances by itself.

export class FakeAudio extends EventTarget {
  /** Every element made since the last reset. @type {FakeAudio[]} */
  static made = [];

  constructor() {
    super();
    this.paused = true;
    this.ended = false;
    this.error = null;
    this.currentTime = 0;
    this.duration = NaN;
    this.src = '';
    this.plays = 0;
    FakeAudio.made.push(this);
  }

  async play() {
    this.plays++;
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }

  load() {}

  removeAttribute(name) {
    if (name === 'src') this.src = '';
    this.currentTime = 0;
    this.error = null;
  }

  /** The file turned out not to be playable. */
  fail() {
    this.error = { code: 4 };
    this.dispatchEvent(new Event('error'));
  }
}
