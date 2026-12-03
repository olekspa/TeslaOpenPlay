const qualityWindowMs = 2000;

// Check only foreground playback. A delayed timer tick can follow background
// throttling or system sleep, so give the player a fresh window in that case.
export class PlaybackProgress {
  constructor(now, clock, timeoutMs) {
    this.timeoutMs = timeoutMs;
    this.lastCheck = this.clockAdvanced = now;
    this.clock = clock;
    this.pending = new Map();
    this.resetFrameQuality();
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
      this.resetFrameQuality();
      return null;
    }
    for (const [track, since] of this.pending) {
      if (now - since >= this.timeoutMs) return track;
    }
    return now - this.clockAdvanced >= this.timeoutMs ? 'clock' : null;
  }

  resetFrameQuality() {
    this.qualityWindowStarted = undefined;
    this.lastFrameAt = undefined;
    this.poorWindows = 0;
  }

  recordFrame(now, late, visible = true) {
    if (!visible) {
      this.resetFrameQuality();
      return false;
    }
    if (this.lastFrameAt !== undefined && now - this.lastFrameAt > qualityWindowMs) this.resetFrameQuality();
    this.lastFrameAt = now;

    let recover = false;
    if (this.qualityWindowStarted !== undefined && now - this.qualityWindowStarted >= qualityWindowMs) {
      // Two busy windows distinguish a recurring deficit from a short burst.
      const poor = this.lateFrames >= 4 && this.lateFrames * 3 >= this.frameCount;
      this.poorWindows = poor ? this.poorWindows + 1 : 0;
      recover = this.poorWindows >= 2;
      this.qualityWindowStarted = undefined;
    }
    if (this.qualityWindowStarted === undefined) {
      if (!late && !this.poorWindows) return false;
      this.qualityWindowStarted = now;
      this.frameCount = 0;
      this.lateFrames = 0;
    }
    ++this.frameCount;
    if (late) ++this.lateFrames;
    return recover;
  }

  async *read(track, first, iterator, onWait, onReadError) {
    try {
      yield first;
      while (true) {
        const before = performance.now();
        this.pending.set(track, before);
        let next;
        try {
          next = await iterator.next();
        } catch (error) {
          onReadError?.(error);
          throw error;
        }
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
