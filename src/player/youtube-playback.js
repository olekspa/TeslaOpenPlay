const DIRECT_START_MS = 18_000;
const SPONSOR_WAIT_MS = 2_000;
const rejectedMediaStatuses = new Set([401, 403, 404, 410]);

export async function fetchYouTubeMedia(url, options) {
  const response = await fetch(url, options);
  if (rejectedMediaStatuses.has(response.status)) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`YouTube media request failed (HTTP ${response.status}).`), {
      code: 'YOUTUBE_MEDIA_REJECTED',
    });
  }
  return response;
}

// Capture controls modify a single remote Firefox tab. Wait for each command
// and its cleanup before letting another selection take ownership of that tab.
export class YouTubePlayback {
  constructor({ player, api, capture, begin, message, update }) {
    Object.assign(this, { player, api, capture, begin, message, update });
    this.pending = Promise.resolve();
    this.session = null;
    this.sourceOwned = false;
    this.captureLease = undefined;
    this.mode = 'idle';
  }

  setMode(mode) {
    this.mode = mode;
    this.update(mode);
  }

  enqueue(work) {
    const operation = this.pending.then(work);
    this.pending = operation.catch(() => {});
    return operation;
  }

  replace(session, keepAudio, { requireIdle = false } = {}) {
    this.session?.controller.abort();
    this.session = session;
    this.setMode(session ? 'starting' : 'idle');
    const stopped = this.player.stop({ keepAudio });
    return this.enqueue(async () => {
      await stopped;
      const warning = await this.releaseSource();
      if (requireIdle && this.sourceOwned) throw new Error(warning);
      if (warning && this.session === session) this.message(warning);
    });
  }

  stop() {
    return this.replace(null, false);
  }

  suspendForPageHide() {
    if (this.mode === 'idle' && this.backgroundRelease) return;
    // A late pagehide request must never stop a newer Firefox selection.
    if (this.mode === 'capture' || this.mode === 'capture-paused') {
      const lease = this.captureLease;
      this.session?.controller.abort();
      this.session = null;
      this.setMode('idle');
      void this.player.stop();
      if (lease) {
        const release = this.backgroundRelease = this.releaseSource({ keepalive: true })
          .catch(() => {})
          .finally(() => { this.backgroundRelease = undefined; });
        void this.enqueue(() => release);
      } else {
        this.sourceOwned = false;
      }
      return;
    }
    // Opening Firefox may have started the source before a capture lease exists.
    // Cancel the selection and let its queued control finish before stopping it.
    if (this.sourceOwned) {
      void this.stop().catch(error => { if (!this.session) this.message(error.message); });
      return;
    }
    // A seek or decoder retry can be opening again after the first frame.
    // Pause that generation too, or it can start audio in the background.
    if (this.mode === 'direct' && this.session?.started && !this.player.paused && !this.player.ended) {
      void this.player.pause();
    } else if (this.mode === 'starting' || (this.mode === 'direct' && !this.session?.started)) {
      this.session?.controller.abort();
      this.session = null;
      this.setMode('idle');
      void this.player.stop();
    }
  }

  async releaseSource(options) {
    if (!this.sourceOwned) return '';
    const result = await this.capture.stop(this.captureLease, options);
    this.sourceOwned = result.sourcePaused === false && !result.sourceClosed;
    if (!this.sourceOwned) this.captureLease = undefined;
    if (result.sourceClosed) return 'Capture stopped and the source page was closed.';
    return this.sourceOwned ? 'Capture stopped. Firefox playback could not be confirmed paused.' : '';
  }

  select(item, { firefox = false, position = 0, skipSponsors = true, quality = '720p30', previousRelease } = {}) {
    if (!/^[\w-]{11}$/.test(item.id || '')) throw new Error('Invalid YouTube video identifier.');
    const session = { item, quality, skipSponsors, firefox, position, controller: new AbortController(), started: false, refreshed: false };
    const ready = Promise.allSettled([this.replace(session, true, { requireIdle: true }), previousRelease]);
    return this.enqueue(async () => {
      try {
        const results = await ready;
        if (this.session !== session) return;
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        if (firefox || item.live) {
          await this.openCapture(session, position, 'Opening in Firefox…');
          return;
        }
        session.deadline = Date.now() + DIRECT_START_MS;
        session.sponsors = session.skipSponsors ? this.loadSponsors(session) : Promise.resolve([]);
        await this.openDirectOrCapture(session, position);
      } catch (error) {
        await this.reportFailure(session, error);
      }
    });
  }

  disableSponsorSkips() {
    if (this.session) this.session.skipSponsors = false;
  }

  async loadSponsors(session) {
    const signal = AbortSignal.any([session.controller.signal, AbortSignal.timeout(SPONSOR_WAIT_MS)]);
    try {
      const data = await this.api('/api/youtube/sponsors/' + session.item.id, { signal });
      return data.segments || [];
    } catch {
      return null;
    }
  }

  async openDirectOrCapture(session, position, allowCapture = true) {
    try {
      const remaining = session.deadline - Date.now();
      if (remaining <= 0) throw new Error('Direct playback took too long to start.');
      const signal = AbortSignal.any([session.controller.signal, AbortSignal.timeout(remaining)]);
      this.message(!allowCapture ? 'Trying a lighter YouTube stream…' :
        session.refreshed ? 'Refreshing YouTube playback…' : 'Preparing direct playback…');
      const qualityQuery = session.quality === '480p30' ? '?quality=480' : '';
      const media = await this.api('/api/youtube/streams/' + session.item.id + qualityQuery, { signal });
      const segments = await session.sponsors;
      // Opting out while a lookup is pending also applies to automatic retries.
      const sponsors = session.skipSponsors ? segments : [];
      if (this.session !== session) return;
      const startupMs = session.deadline - Date.now();
      if (startupMs <= 0) throw new Error('Direct playback took too long to start.');
      session.height = media.height;
      this.setMode('direct');
      this.begin(media.title || session.item.title, media.streamUrl, {
        audioUrl: media.audioUrl, duration: media.duration, sponsors: sponsors || [],
        browserAudio: Boolean(media.audioUrl),
        adaptOnLateFrames: media.height > 480 && session.quality !== '480p30',
        startAt: position, startupMs, fetchFn: fetchYouTubeMedia, preserveAudioOnError: true,
      });
      const notices = [];
      if (!allowCapture && media.height === 480) notices.push('Stream stalled. Retrying in 480p.');
      if (Number.isFinite(media.height) && media.height > 0 && media.height < 480) {
        const limit = session.quality === '480p30' ? '480p source' : '480p or higher source';
        notices.push(`Playing at ${media.height}p. A compatible ${limit} was unavailable.`);
      }
      if (!sponsors) notices.push('SponsorBlock is unavailable for this video.');
      if (notices.length) this.message(notices.join(' '));
    } catch (error) {
      if (this.session !== session) return;
      if (!allowCapture || error.status === 503) throw error;
      await this.fallback(session, position, error);
    }
  }

  markFrame() {
    if (this.mode === 'direct' && this.session) this.session.started = true;
  }

  handlePlayerError(error) {
    const session = this.session;
    if (!session) return false;
    if (this.mode === 'capture') {
      this.setMode('capture-starting');
      void this.enqueue(() => this.reportFailure(session, error)).catch(() => {});
      return true;
    }
    if (this.mode !== 'direct') return false;
    if (session.started && error.code === 'PLAYBACK_MEDIA_STALLED' && session.quality !== '480p30' && session.height > 480) {
      const position = this.player.position;
      session.quality = '480p30';
      session.deadline = Date.now() + DIRECT_START_MS;
      this.setMode('starting');
      void this.enqueue(async () => {
        if (this.session !== session) return;
        try {
          await this.openDirectOrCapture(session, position, false);
        } catch (failure) {
          if (this.session !== session) return;
          this.setMode('direct');
          this.player.discardPreparedAudio?.();
          this.message('Could not switch to a lighter stream. ' + failure.message);
        }
      });
      return true;
    }
    const rejected = error.code === 'YOUTUBE_MEDIA_REJECTED';
    if (session.started && !rejected) return false;
    const position = this.player.position;
    this.setMode('starting');
    void this.enqueue(async () => {
      if (this.session !== session) return;
      try {
        if (rejected && !session.refreshed && (session.started || Date.now() < session.deadline)) {
          session.refreshed = true;
          if (session.started) session.deadline = Date.now() + DIRECT_START_MS;
          await this.openDirectOrCapture(session, position);
        } else {
          await this.fallback(session, position, error);
        }
      } catch (failure) {
        await this.reportFailure(session, failure);
      }
    });
    return true;
  }

  async fallback(session, position, error) {
    if (session.fellBack) throw error;
    await this.openCapture(session, position, 'Switching to Firefox capture…', error);
  }

  async openCapture(session, position, status, directError) {
    if (!(await this.capture.available())) throw directError || new Error('Firefox capture is unavailable.');
    if (this.session !== session) return;
    session.fellBack = Boolean(directError);
    this.setMode('capture-starting');
    await this.player.stop({ keepAudio: true });
    if (this.session !== session) return;
    this.message(status);
    this.sourceOwned = true;
    await this.capture.open(session.item, position);
    if (this.session !== session) return;
    const source = await this.capture.play(session.item.id, position);
    if (this.session !== session) return;
    this.message('Waiting for Firefox to present the video…');
    await this.startCapture(session);
    if (this.session !== session) return;
    this.setMode('capture');
    this.begin(session.item.title, '/capture/index.m3u8', { live: true });
    if (position >= 1) this.message(source.positionConfirmed
      ? 'Switched to Firefox and resumed near your playback position.'
      : 'Switched to Firefox. The resume position could not be confirmed.');
    else if (session.fellBack) this.message('Playing via Firefox capture.');
  }

  async startCapture(session) {
    // Retain the lease even if polling fails or is cancelled during startup.
    const { signal } = session.controller;
    this.captureLease = await this.capture.start(session.item.id, signal, session.quality);
    if (this.session === session) await this.capture.waitUntilReady?.(signal);
  }

  toggleCapture() {
    const session = this.session;
    const previous = this.mode;
    if (previous !== 'capture' && previous !== 'capture-paused') return;
    this.setMode('capture-starting');
    return this.enqueue(async () => {
      if (this.session !== session) return;
      try {
        if (previous === 'capture') {
          await this.player.pause();
          if (this.session !== session) return;
          const warning = await this.releaseSource();
          if (this.session !== session) return;
          if (warning) {
            await this.player.stop();
            if (this.session !== session) return;
            this.setMode('failed');
            this.message(warning + ' Select the video again to resume.');
          } else {
            this.setMode('capture-paused');
            this.message('Paused.');
          }
          return;
        }
        this.sourceOwned = true;
        await this.capture.play(session.item.id, 0);
        if (this.session !== session) return;
        await this.startCapture(session);
        if (this.session !== session) return;
        this.setMode('capture');
        this.begin(session.item.title, '/capture/index.m3u8', { live: true });
      } catch (error) {
        await this.reportFailure(session, error);
      }
    });
  }

  controlCapture(action) {
    const session = this.session;
    return this.enqueue(async () => {
      if (this.session === session && this.mode === 'capture') await this.capture.control(action);
    });
  }

  async reportFailure(session, error) {
    if (this.session !== session) return;
    if (session.started) session.position = this.player.position;
    await this.player.stop();
    let warning;
    try {
      warning = await this.releaseSource();
    } catch {
      warning = 'Firefox capture cleanup failed. Press Stop to retry.';
    }
    if (this.session !== session) return;
    this.setMode('failed');
    this.message([error.message, warning].filter(Boolean).join(' '));
  }
}
