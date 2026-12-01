// Check only foreground playback. A delayed timer tick can follow background
// throttling or system sleep, so give the player a fresh window in that case.
export class PlaybackProgress {
  constructor(now, clock, timeoutMs) {
    this.timeoutMs = timeoutMs;
    this.lastCheck = this.clockAdvanced = now;
    this.clock = clock;
    this.pending = new Map();
  }

  check(now, clock, visible) {
    const reset = !visible || this.hidden || now - this.lastCheck > 3000;
    this.hidden = !visible;
    this.lastCheck = now;
    if (reset || Math.abs(clock - this.clock) >= 0.01) {
      this.clockAdvanced = now;
      this.clock = clock;
    }
    if (reset) {
      for (const track of this.pending.keys()) this.pending.set(track, now);
      return null;
    }
    for (const [track, since] of this.pending) {
      if (now - since >= this.timeoutMs) return track;
    }
    return now - this.clockAdvanced >= this.timeoutMs ? 'clock' : null;
  }

  async *read(track, first, iterator, onWait) {
    try {
      yield first;
      while (true) {
        const before = performance.now();
        this.pending.set(track, before);
        const next = await iterator.next();
        this.pending.delete(track);
        if (next.done) return;
        onWait?.(performance.now() - before);
        yield next.value;
      }
    } finally {
      this.pending.delete(track);
      await iterator.return();
    }
  }
}
