// Keep the existing track, range cache and audio output. A decoder read can
// still be pending when the tab becomes visible, so don't wait for it to
// finish before asking for frames at the current media time.
export class YouTubeFrames {
  constructor(sink, origin, start, fallback) {
    this.sink = sink;
    this.origin = origin;
    this.position = start;
    this.fallback = fallback;
    this.current = sink.canvases(origin + start);
  }

  restart(position) {
    if (!this.current) return;
    const previous = this.current;
    this.position = position;
    this.current = this.sink.canvases(this.origin + position);
    this.interrupt?.();
    // The abandoned iterator can report a late decode error during disposal.
    void previous.return().catch(() => {});
  }

  async next() {
    while (this.current) {
      const source = this.current;
      const changed = new Promise(resolve => { this.interrupt = resolve; });
      try {
        const frame = await Promise.race([source.next(), changed]);
        if (source !== this.current) continue;
        if (Number.isFinite(frame.value?.timestamp)) {
          this.position = Math.max(this.position, frame.value.timestamp - this.origin + (frame.value.duration || 0));
        }
        return frame;
      } catch (error) {
        if (source !== this.current) continue;
        // A hardware decoder can fail even on its very first read. Swap
        // only the video sink so queued sound and pending audio survive.
        const replacement = this.fallback?.(error);
        if (!replacement) throw error;
        this.fallback = undefined;
        this.sink = replacement;
        this.restart(this.position);
      } finally {
        this.interrupt = null;
      }
    }
    return { done: true };
  }

  async return() {
    const source = this.current;
    this.current = null;
    this.interrupt?.();
    await source?.return();
  }
}
