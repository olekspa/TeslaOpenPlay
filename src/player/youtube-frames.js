// Keep the existing track, range cache and audio output. A decoder read can
// still be pending when the tab becomes visible, so don't wait for it to
// finish before asking for frames at the current media time.
export class YouTubeFrames {
  constructor(sink, origin, start) {
    this.sink = sink;
    this.origin = origin;
    this.current = sink.canvases(origin + start);
  }

  restart(position) {
    if (!this.current) return;
    const previous = this.current;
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
        if (source === this.current) return frame;
      } catch (error) {
        if (source === this.current) throw error;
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
