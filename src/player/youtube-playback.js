const DIRECT_START_MS = 18_000;
const SPONSOR_WAIT_MS = 2_000;
const rejectedMediaStatuses = new Set([401, 403, 404, 410]);

export async function fetchYouTubeMedia(url, options) {
  // Open-ended reads can take tens of seconds to reach the resume point.
  // UrlSource continues a partial response from its next unread byte.
  if (options?.headers) {
    const headers = new Headers(options.headers);
    const match = /^bytes=(\d+)-$/i.exec(headers.get('range') || '');
    if (match) {
      const start = Number(match[1]);
      const end = start + 1024 * 1024 - 1;
      if (Number.isSafeInteger(end)) {
        headers.set('range', `bytes=${start}-${end}`);
        options = { ...options, headers };
      }
    }
  }
  const response = await fetch(url, options);
  if (rejectedMediaStatuses.has(response.status)) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`YouTube media request failed (HTTP ${response.status}).`), {
      code: 'YOUTUBE_MEDIA_REJECTED',
    });
  }
  return response;
}

export function captureError(status, tag) {
  if (!status) return;
  if (status.state === 'idle' || status.state === 'stopped') return 'Firefox capture stopped. Select the video again.';
  if (tag && status.tag !== tag) return 'This Firefox session has been replaced.';
  if (status.state === 'source-error') return 'YouTube failed in Firefox. Select the video again.';
}

export function autoQuality(connection, constrainedUntil = 0, now = Date.now()) {
  return connection?.saveData || connection?.downlink > 0 && connection.downlink < 4 ||
    ['slow-2g', '2g', '3g'].includes(connection?.effectiveType) || now < constrainedUntil ? '480p30' : '720p30';
}

// Firefox can be many seconds ahead. Only use source samples at or before
// the consumed capture timestamp, so a pending remote seek isn't applied early.
export function viewerPosition(session, elapsed) {
  const time = Math.max(0, elapsed || 0);
  const sample = session.samples?.findLast(s => s.capture <= time);
  const estimate = sample ? sample.source + time - sample.capture : session.position + time;
  return Math.max(0, Math.min(604800, Math.floor(estimate)));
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
    clearTimeout(this.healthTimer);
    this.recoveryLookup?.abort();
    this.recoveryLookup = undefined;
    this.mode = mode;
    if (mode === 'capture' && this.capture.status) {
      this.watchCapture(this.session, this.captureLease);
    }
    this.update(mode);
  }

  watchCapture(session, lease) {
    this.healthTimer = setTimeout(() => this.checkCapture(session, lease), 4000);
  }

  recoveryPosition(session, failedAt) {
    // Firefox may be far ahead of the audio that actually reached the viewer.
    // A stalled source can also produce silence after its last known position.
    const consumed = this.player.consumedCaptureTime?.();
    const position = Number.isFinite(consumed) ? viewerPosition(session, consumed) : session.position;
    return Number.isSafeInteger(failedAt) && failedAt >= 0 ? Math.min(position, failedAt) : position;
  }

  async checkCapture(session, lease) {
    let status;
    try {
      status = await this.capture.status(session.controller.signal);
    } catch {
      // One failed status poll does not imply a failed stream.
    }
    if (this.mode !== 'capture' || this.session !== session || this.captureLease !== lease) return;
    if (status?.tag && status.tag === this.capture.tag && !session.item.live &&
        Number.isSafeInteger(status.sourceSeconds) && status.sourceSeconds >= 0 &&
        Number.isFinite(status.captureSeconds) && status.captureSeconds >= 0) {
      const samples = session.samples ??= [];
      if (!samples.length || status.captureSeconds > samples.at(-1).capture) {
        samples.push({ source: status.sourceSeconds, capture: status.captureSeconds });
        if (samples.length > 32) samples.shift();
      }
    }
    // The source can end well ahead of the viewer. Let scheduled audio
    // drain to the observed end before releasing the lease and advancing.
    if (status?.tag && status.tag === this.capture.tag && !session.item.live && this.player.playing &&
        Number.isFinite(status.endedAtCapture) && status.endedAtCapture >= 0 &&
        this.player.consumedCaptureTime?.() >= status.endedAtCapture) {
      this.player.finishCapture();
      return;
    }
    const failure = captureError(status, this.capture.tag);
    if (failure) {
      const ownFailure = status.state === 'source-error' && status.tag && status.tag === this.capture.tag;
      const position = this.recoveryPosition(session, ownFailure ? status.firefoxFailedAt : undefined);
      if (ownFailure && !session.item.live) {
        return this.recoverCapture(session, lease, position);
      }
      if (!session.item.live) session.position = position;
      this.setMode('starting');
      return this.enqueue(() => this.reportFailure(session, new Error(failure)));
    }
    // A signed-in page can keep encoding silent pictures while it retries.
    // Start preparing an alternative on an explicit player error, not silence.
    if (status?.state === 'ready' && status.tag && status.tag === this.capture.tag && !session.item.live &&
        !Number.isFinite(status.endedAtCapture) && Number.isInteger(status.reloads) &&
        status.reloads > session.checkedReloads && this.player.playing) {
      session.checkedReloads = status.reloads;
      const controller = this.recoveryLookup = new AbortController();
      const signal = AbortSignal.any([session.controller.signal, controller.signal, AbortSignal.timeout(12000)]);
      const sponsors = session.skipSponsors ? this.loadSponsors(session) : Promise.resolve([]);
      let prepared;
      let recoveryInputs;
      try {
        const direct = await this.lookupDirect(session, signal, true);
        signal.throwIfAborted();
        const consumed = this.recoveryPosition(session, status.sourceSeconds);
        const target = Number.isSafeInteger(status.sourceSeconds)
          ? Math.max(0, Math.min(consumed + 4, status.sourceSeconds)) : consumed;
        recoveryInputs = await this.player.prepareYouTubeRecovery?.(direct.media, target, fetchYouTubeMedia, signal);
        const [segments, latest] = await Promise.all([sponsors, this.capture.status(signal)]);
        if (latest?.tag === status.tag && ['ready', 'source-error'].includes(latest.state) &&
            !Number.isFinite(latest.endedAtCapture)) {
          prepared = { ...direct, segments, recoveryInputs, failedAt: status.sourceSeconds };
        }
      } catch {
        // Keep the existing capture and bounded source retries on a miss.
      }
      try {
        if (this.recoveryLookup !== controller) return;
        this.recoveryLookup = undefined;
        if (prepared && !signal.aborted) {
          return await this.recoverCapture(session, lease, this.recoveryPosition(session, prepared.failedAt), prepared);
        }
      } finally {
        // The new player claims its inputs synchronously. Dispose only
        // unclaimed inputs, including a cancelled seek or replaced lease.
        recoveryInputs?.dispose();
      }
    }
    this.watchCapture(session, lease);
  }

  recoverCapture(session, lease, position, prepared) {
    if (this.mode !== 'capture' || this.session !== session || this.captureLease !== lease || session.item.live) return;
    this.setMode('starting');
    return this.enqueue(async () => {
      if (this.session !== session) return;
      try {
        session.position = position;
        this.message('Firefox playback failed. Switching to direct playback…');
        if (!prepared) {
          await this.player.stop({ keepAudio: true });
          if (this.session !== session) return;
          const warning = await this.releaseSource();
          if (this.session !== session) return;
          if (this.sourceOwned) throw new Error(warning);
        }
        session.firefox = false;
        session.fellBack = true;
        session.started = false;
        session.refreshed = false;
        session.deadline = Date.now() + DIRECT_START_MS;
        session.sponsors = prepared ? Promise.resolve(prepared.segments) :
          session.skipSponsors ? this.loadSponsors(session) : Promise.resolve([]);
        await this.openDirectOrCapture(session, position, true, prepared);
        if (prepared && this.session === session) {
          const warning = await this.releaseSource().catch(() => 'Firefox cleanup failed. Press Stop to retry.');
          if (warning && this.session === session) this.message(warning);
        }
      } catch (error) {
        await this.reportFailure(session, error);
      }
    });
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
    // Keep ordering with the pending open even when the page is leaving.
    if (this.sourceOwned) {
      this.session?.controller.abort();
      this.session = null;
      this.setMode('idle');
      void this.player.stop();
      void this.enqueue(() => this.releaseSource({ keepalive: true })).catch(() => {});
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
    if (result.released === false) return 'This Firefox session has been replaced.';
    if (result.sourceClosed) return 'Capture stopped and the source page was closed.';
    return this.sourceOwned ? 'Capture stopped. Firefox playback could not be confirmed paused.' : '';
  }

  select(item, { firefox = false, position = 0, skipSponsors = true, quality = '720p30', previousRelease } = {}) {
    if (!/^[\w-]{11}$/.test(item.id || '')) throw new Error('Invalid YouTube video identifier.');
    const auto = quality === 'auto';
    if (auto) quality = autoQuality(globalThis.navigator?.connection, this.constrainedUntil);
    const audioOnly = quality === 'audio';
    if (audioOnly) firefox = false;
    const session = { selectedAt: performance.now(), item, quality, auto, audioOnly, skipSponsors, firefox, position, controller: new AbortController(), started: false, refreshed: false };
    const ready = Promise.allSettled([this.replace(session, true, { requireIdle: true }), previousRelease]);
    return this.enqueue(async () => {
      try {
        const results = await ready;
        if (this.session !== session) return;
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        if (audioOnly && item.live) throw new Error('Audio only is available for prerecorded YouTube videos.');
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

  async lookupDirect(session, signal, recovery = false) {
    const query = new URLSearchParams();
    if (session.audioOnly) query.set('quality', 'audio');
    else {
      if (session.quality === '480p30') query.set('quality', '480');
      if (globalThis.document?.createElement?.('audio').canPlayType('audio/webm; codecs="opus"')) query.set('opus', '1');
      if (recovery) query.set('recovery', '1');
    }
    const lookupAt = performance.now();
    const media = await this.api('/api/youtube/streams/' + session.item.id + (query.size ? '?' + query : ''), { signal });
    return { media, lookupAt, lookupMs: performance.now() - lookupAt };
  }

  async openDirectOrCapture(session, position, allowCapture = true, prepared) {
    try {
      const remaining = session.deadline - Date.now();
      if (remaining <= 0) throw new Error('Direct playback took too long to start.');
      const signal = AbortSignal.any([session.controller.signal, AbortSignal.timeout(remaining)]);
      this.message(!allowCapture ? 'Trying a lighter YouTube stream…' :
        session.refreshed ? 'Refreshing YouTube playback…' : 'Preparing direct playback…');
      const { media, lookupAt, lookupMs } = prepared ?? await this.lookupDirect(session, signal);
      if (session.audioOnly && !media.audioOnly) throw new Error('This server does not offer audio-only playback.');
      const segments = await session.sponsors;
      // Opting out while a lookup is pending also applies to automatic retries.
      const sponsors = session.skipSponsors ? segments : [];
      if (this.session !== session) return;
      const startupMs = session.deadline - Date.now();
      if (startupMs <= 0) throw new Error('Direct playback took too long to start.');
      session.height = media.height;
      this.setMode('direct');
      this.begin(media.title || session.item.title, media.streamUrl, {
        startup: { route: session.audioOnly ? 'YouTube audio' : media.hls ? 'YouTube HLS' : 'YouTube direct', lookupMs,
          selectedAt: session.selectedAt ?? lookupAt },
        youtubeDirect: true, youtubeHls: media.hls === true,
        audioOnly: session.audioOnly, audioUrl: media.audioUrl, duration: media.duration, sponsors: sponsors || [],
        // A fresh HTMLAudioElement may defer play() indefinitely in a hidden tab.
        // Continue on the gesture-unlocked Web Audio clock during recovery.
        browserAudio: !prepared && Boolean(media.audioUrl) && !globalThis.document?.hidden,
        recoveryInputs: prepared?.recoveryInputs,
        captureTail: Number.isFinite(prepared?.failedAt) ? Math.max(0, prepared.failedAt - position) : 0,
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
      if (session.audioOnly || !allowCapture || error.status === 503) throw error;
      await this.fallback(session, position, error);
    }
  }

  markFrame() {
    if (this.session) this.session.selectedAt = undefined;
    if (this.mode === 'direct' && this.session) this.session.started = true;
  }

  handlePlayerError(error) {
    const session = this.session;
    if (!session) return false;
    if (session.auto && error.code === 'PLAYBACK_MEDIA_STALLED') {
      this.constrainedUntil = Date.now() + 120000;
      if (this.mode === 'capture' && !session.item.live && session.quality === '720p30') {
        const position = viewerPosition(session, this.player.consumedCaptureTime?.() ?? this.player.position);
        this.setMode('capture-starting');
        void this.enqueue(async () => {
          if (this.session !== session) return;
          try {
            const warning = await this.releaseSource();
            if (this.session !== session) return;
            if (warning) throw new Error(warning);
            session.quality = '480p30';
            await this.openCapture(session, position, 'Retrying Firefox at 480p…');
          } catch (failure) {
            await this.reportFailure(session, failure);
          }
        });
        return true;
      }
    }
    if (this.mode === 'capture') {
      if (!session.item.live) session.position = this.recoveryPosition(session);
      this.setMode('capture-starting');
      void this.enqueue(() => this.reportFailure(session, error)).catch(() => {});
      return true;
    }
    if (this.mode !== 'direct') return false;
    if (session.started && error.code === 'PLAYBACK_MEDIA_STALLED' && session.quality !== '480p30' && session.height > 480) {
      if (session.retriedOriginal) return false;
      const position = this.player.position;
      const original = this.player.url;
      const previousQuality = session.quality;
      session.quality = '480p30';
      session.deadline = Date.now() + DIRECT_START_MS;
      this.setMode('starting');
      void this.enqueue(async () => {
        if (this.session !== session) return;
        try {
          await this.openDirectOrCapture(session, position, false);
        } catch (failure) {
          if (this.session !== session) return;
          session.quality = previousQuality;
          this.setMode('direct');
          // A failed lookup for a different rendition doesn't invalidate the
          // current grants. Reopen once at the consumed position, with the
          // same audio preference unless the tab is already hidden.
          const options = this.player.options;
          if (original && original === this.player.url && options?.youtubeDirect && !this.player.paused) {
            session.retriedOriginal = true;
            this.begin(session.item.title, original, { ...options, startAt: position,
              browserAudio: options.browserAudio && !globalThis.document?.hidden,
              skipFrom: undefined, startupMs: DIRECT_START_MS });
            this.message('Could not switch to a lighter stream. Resuming the original stream.');
            return;
          }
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
    if (session.fellBack || session.audioOnly) throw error;
    await this.openCapture(session, position, 'Switching to Firefox capture…', error);
  }

  async openCapture(session, position, status, directError) {
    if (!(await this.capture.available())) throw directError || new Error('Firefox capture is unavailable.');
    if (this.session !== session) return;
    // The live HLS timeline starts at zero and is unrelated to the title's position.
    session.position = position;
    session.samples = [];
    session.checkedReloads = 0;
    session.started = false;
    session.fellBack = Boolean(directError);
    this.setMode('capture-starting');
    await this.player.stop({ keepAudio: true });
    if (this.session !== session) return;
    this.message(status);
    const lease = this.captureLease = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    this.sourceOwned = true;
    const lookupAt = performance.now();
    const opened = await this.capture.open(session.item, position, session.skipSponsors, session.quality, lease);
    const playAt = performance.now();
    if (this.session !== session) return;
    const source = await this.capture.play(session.item.id, position, lease);
    if (this.session !== session) return;
    const captureAt = performance.now();
    this.message('Waiting for Firefox to present the video…');
    await this.startCapture(session);
    if (this.session !== session) return;
    this.setMode('capture');
    this.begin(session.item.title, '/capture/index.m3u8', { live: true,
      startup: { selectedAt: session.selectedAt ?? lookupAt,
        route: opened?.sourceKind === 'watch' ? 'Firefox · signed-in page' :
          opened?.sourceKind === 'relay' ? 'Firefox · media relay' : 'Firefox',
        lookupMs: playAt - lookupAt, playMs: captureAt - playAt, captureMs: performance.now() - captureAt },
      adaptOnLateFrames: session.auto && !session.item.live && session.quality === '720p30',
      preserveAudioOnError: session.auto });
    if (position >= 1) this.message(source.positionConfirmed
      ? 'Switched to Firefox and resumed near your playback position.'
      : 'Switched to Firefox. The resume position could not be confirmed.');
    else if (session.fellBack) this.message('Playing via Firefox capture.');
  }

  async startCapture(session) {
    // Retain the lease even if polling fails or is cancelled during startup.
    const { signal } = session.controller;
    this.captureLease = await this.capture.start(session.item.id, signal, session.quality, this.captureLease) ?? this.captureLease;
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
          if (!session.item.live) session.position = viewerPosition(session, this.player.consumedCaptureTime?.() ?? this.player.position);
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
        // A pause releases ownership. Even a live broadcast must acquire a
        // fresh lease rather than playing whichever tab happens to be open.
        await this.openCapture(session, session.item.live ? 0 : session.position,
          session.item.live ? 'Reopening the live broadcast…' : 'Resuming Firefox near the last displayed frame…');
      } catch (error) {
        await this.reportFailure(session, error);
      }
    });
  }

  controlCapture(action) {
    const lease = this.captureLease;
    const session = this.session;
    return this.enqueue(async () => {
      if (this.session === session && this.mode === 'capture' && this.captureLease === lease) await this.capture.control(action, lease);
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
    this.message([error.message, warning === error.message ? '' : warning].filter(Boolean).join(' '));
  }
}
