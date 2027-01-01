import { resilientRead } from './continuity.js';
import { normalizeSegments, segmentAt } from './sponsors.js';
import { audioTimelineOrigin } from './timeline.js';
import { PlaybackProgress } from './playback-progress.js';
import { YouTubeFrames } from './youtube-frames.js';
import { bufferJellyfinSeek } from './jellyfin-media.js';

function publicGateway(location) {
  return location?.protocol === 'https:' && location.port === '10000' &&
    location.hostname.endsWith('.ts.net');
}

// Allow two additional two-second HLS segments for variable delivery latency.
// Keep the scheduling horizon ahead of the initial playback offset.
// The public gateway on port 10000 can briefly pause delivery for several
// more seconds. Keep this extra delay off the LAN and direct playback.
export function captureReserveSeconds(location = globalThis.location) {
  return publicGateway(location) ? 10 : 4;
}
const captureReserve = captureReserveSeconds();
// Only shorten foreground-only sessions after sustained healthy delivery.
// Keep the full scheduling horizon even when starting sooner.
export function initialReserve(normal, backgroundEnabled, hidden, proven, metrics) {
  return backgroundEnabled === false && !hidden && proven && !metrics.failedRequests &&
    metrics.headerWaitMaxMs != null && metrics.headerWaitMaxMs < 500 ? normal - 2 : normal;
}

// The public route can take several seconds to deliver the next HLS
// fragment. Build the reserve before the tab switch and keep it on return.
export function publicJellyfinReserve(options, location = globalThis.location) {
  return options?.jellyfinHls && options.backgroundEnabled !== false && publicGateway(location) ? 10 : 0;
}

// A hidden tab can lose timer delivery while the Web Audio clock keeps running.
export function audioHorizon(live, hidden, reserve = captureReserve) {
  if (live) return 4 + reserve;
  return hidden ? 12 : 2;
}

export function audioStarved(metrics, now, clock, pending, state) {
  return state === 'running' && pending && metrics.audioEnd != null &&
    clock > metrics.audioEnd + 1 && now - metrics.lastAudioAt > 12000;
}

const rangeCacheBytes = 16 * 1024 * 1024;
const timelineUpdateIntervalMs = 250;
const longFrameGapMs = 250;
const videoDecoderErrors = new Set(['NotSupportedError', 'OperationError', 'EncodingError']);
const mediaRetry = live => (attempt, error) =>
  !['YOUTUBE_MEDIA_REJECTED', 'JELLYFIN_MEDIA_GONE', 'JELLYFIN_AUTH_REQUIRED'].includes(error?.code) &&
  attempt < (live ? 5 : 2) ? Math.min(2.5, 0.5 * (attempt + 1)) : null;

// Approximate signal activity for diagnostics only. No samples are retained,
// and quiet content never participates in stall detection or recovery.
function hasSignal(buffer, offset) {
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel);
    for (let i = Math.floor(offset * buffer.sampleRate); i < samples.length; i += 16) {
      if (Math.abs(samples[i]) > 0.002) return true;
    }
  }
  return false;
}

let decoderModule;
function loadDecoder() {
  return decoderModule ??= import('mediabunny')
    .then(({ ALL_FORMATS, HLS_FORMATS, AudioBufferSink, CanvasSink, EncodedPacketSink, Input, UrlSource }) =>
      ({ ALL_FORMATS, HLS_FORMATS, AudioBufferSink, CanvasSink, EncodedPacketSink, Input, UrlSource }))
    .catch(error => {
      decoderModule = undefined;
      throw error;
    });
}

// Video always renders to canvas. The audio output supplies the playback clock.
export class CanvasPlayer {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas; this.ctx = canvas.getContext('2d', { alpha: false });
    this.onTime = callbacks.onTime || (() => {}); this.onState = callbacks.onState || (() => {});
    this.onError = callbacks.onError || (() => {}); this.onSkip = callbacks.onSkip || (() => {}); this.generation = 0;
    this.onSkipFailure = callbacks.onSkipFailure || (() => {});
    this.onFirstFrame = callbacks.onFirstFrame || (() => {});
    this.onNetwork = callbacks.onNetwork || (() => {});
    this.keepForNext = callbacks.keepForNext || (() => false);
    this.onVideoSize = callbacks.onVideoSize || (() => {});
    this.inputs = []; this.nodes = new Set(); this.position = 0; this.duration = 0; this.preparedAudio = null;
  }
  prepareAudio() {
    // Called synchronously from a result click, before slow source navigation.
    if (!this.preparedAudio || this.preparedAudio.state === 'closed') this.preparedAudio = new AudioContext();
    this.preparedAudio.resume().catch(() => {});
  }
  preparePlayback() {
    this.prepareAudio();
    void loadDecoder().catch(() => {});
  }
  discardPreparedAudio() {
    const audio = this.preparedAudio; this.preparedAudio = null;
    if (audio && audio.state !== 'closed') audio.close().catch(() => {});
    this.releaseBrowserAudio(this.preparedBrowserAudio);
    this.preparedBrowserAudio = null;
  }
  prepareBrowserAudio() {
    if (!this.options?.audioUrl) return false;
    this.releaseBrowserAudio(this.preparedBrowserAudio);
    const audio = new Audio(this.options.audioUrl);
    audio.muted = true;
    audio.currentTime = this.position;
    audio.play().catch(() => {});
    this.preparedBrowserAudio = { audio };
    return true;
  }
  switchAudioOutput() {
    if (!this.options?.audioUrl) return;
    const browserAudio = !this.options.browserAudio;
    if (this.paused) {
      this.options = { ...this.options, browserAudio };
      this.onState('paused');
      return;
    }
    if (browserAudio) this.prepareBrowserAudio();
    else this.prepareAudio();
    return this.play(this.url, { ...this.options, browserAudio, skipFrom: undefined, startupMs: undefined, startAt: this.position });
  }
  releaseBrowserAudio(prepared) {
    if (!prepared) return;
    prepared.audio.onerror = null;
    prepared.audio.pause();
    prepared.audio.removeAttribute('src');
    prepared.audio.load();
  }
  // A cold file seek can need several network round trips. Open both
  // tracks and fill the decoder's own range caches while capture still
  // supplies picture and sound. This never starts another audio output.
  async prepareYouTubeRecovery(media, position, fetchMedia, signal) {
    const { ALL_FORMATS, EncodedPacketSink, Input, UrlSource } = await loadDecoder();
    signal.throwIfAborted();
    const inputs = [];
    const open = url => {
      const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(url, {
        fetchFn: (...args) => fetchMedia(...args), maxCacheSize: rangeCacheBytes,
        getRetryDelay: mediaRetry(false),
      }) });
      inputs.push(input);
      return input;
    };
    const dispose = () => {
      signal.removeEventListener('abort', dispose);
      for (const input of inputs.splice(0)) input.dispose();
    };
    signal.addEventListener('abort', dispose, { once: true });
    try {
      const input = open(media.streamUrl);
      const audioInput = media.audioUrl ? open(media.audioUrl) : input;
      const [video, audio] = await Promise.all([input.getPrimaryVideoTrack(), audioInput.getPrimaryAudioTrack()]);
      if (!video || !audio) throw new Error('Incomplete replacement stream.');
      const [videoOrigin, audioFirst, videoOk, audioOk] = await Promise.all([
        video.getFirstTimestamp(), audio.getFirstTimestamp(), video.canDecode(), audio.canDecode(),
      ]);
      if (!videoOk || !audioOk) throw codecError(videoOk ? 'audio' : 'video');
      const origin = audioTimelineOrigin(videoOrigin, audioFirst, Boolean(media.audioUrl));
      const [picture, sound] = await Promise.all([
        new EncodedPacketSink(video).getKeyPacket(videoOrigin + position),
        new EncodedPacketSink(audio).getPacket(origin + position),
      ]);
      signal.throwIfAborted();
      if (!picture || !sound) throw new Error('Replacement stream is missing media at the resume point.');
      return { dispose, claim: owner => {
        if (!inputs.length) return;
        signal.removeEventListener('abort', dispose);
        owner.push(...inputs.splice(0));
        return { input, audioInput, setFetch: fn => { fetchMedia = fn; } };
      } };
    } catch (error) {
      dispose();
      throw error;
    }
  }
  takeCaptureTail(limit) {
    if (!this.playing || !this.options?.live || !this.audio || this.preparedAudio || this.audio.state !== 'running') return;
    const now = this.audio.currentTime;
    const seconds = Math.min(2.5, limit, (this.metrics?.audioEnd ?? now) - now);
    this.retainAudio();
    if (!(seconds > 0)) return;
    // Continue the already queued, known-good prefix during decoder startup.
    // Retire the old scheduler, and let Stop/Pause still own these nodes.
    const nodes = this.nodes;
    this.nodes = new Set();
    for (const node of nodes) {
      try { node.stop(now + seconds); } catch { /* Already ended. */ }
    }
    return { nodes, end: now + seconds, seconds };
  }
  async play(url, options = {}) {
    const consumed = options.startAt || 0;
    const tail = options.youtubeDirect && !options.browserAudio && this.takeCaptureTail(options.captureTail);
    if (options.captureTail) options = { ...options, captureTail: 0, startAt: consumed + (tail?.seconds || 0) };
    const generation = ++this.generation;
    const hardwareAcceleration = options.useBrowserDecoderDefault ? 'no-preference' : 'prefer-hardware';
    const metrics = this.metrics = {
      openedAt: performance.now(), firstFrameMs: null, frameWaitMaxMs: null,
      lastDrawAt: null, longestFrameGapMs: null, longFrameGaps: 0,
      drawIntervals: 0, drawElapsedMs: 0, requests: 0, failedRequests: 0, headerWaitMaxMs: null,
      framesDrawn: 0, lateFrames: 0, width: 0, height: 0, audioEnd: null, audioOutput: null,
      audioBuffers: 0, activeBuffers: 0, audioGaps: 0, maxAudioGapMs: 0,
      hardwareAcceleration,
    };
    this.ended = false;
    this.paused = false;
    this.playing = false;
    this.url = url; this.options = options; this.position = options.startAt || 0;
    this.duration = Number.isFinite(options.duration) && options.duration > 0 ? options.duration : 0;
    this.skipSponsors = Boolean(options.sponsors?.length);
    const openingSkip = segmentAt(normalizeSegments(options.sponsors, options.duration || Infinity), this.position);
    if (openingSkip && openingSkip.segment[1] + 0.25 < (options.duration || Infinity)) {
      this.options = options = { ...options, skipFrom: this.position };
      this.position = openingSkip.segment[1] + 0.05;
    }
    const target = this.position;
    this.cleanup();
    const primed = options.recoveryInputs?.claim(this.inputs);
    if (options.recoveryInputs) this.options = options = { ...options, recoveryInputs: undefined };
    if (tail) {
      // The old audio is still playing. Keep its last picture and Pause
      // available, and report consumed time rather than the upcoming seek.
      this.nodes = tail.nodes;
      this.playing = true;
      this.start = this.position = consumed;
      this.base = tail.end - tail.seconds;
      metrics.audioOutput = 'Web Audio';
      metrics.audioEnd = tail.end;
    }
    this.onState(tail ? 'playing' : 'loading');
    if (generation !== this.generation) return;
    const startupMs = options.startupMs ?? 45000;
    const loadingTimer = setTimeout(() => this.fail(new Error('Playback took too long to load. Try the video again.'), generation), startupMs);
    const tailTimer = tail && setTimeout(() => {
      if (generation !== this.generation) return;
      this.syncOnDemandTime();
      this.playing = false;
      this.onState('loading');
    }, tail.seconds * 1000);
    const stopLoading = this.stopLoadingWatch = () => {
      clearTimeout(loadingTimer);
      if (tailTimer) clearTimeout(tailTimer);
      if (this.stopLoadingWatch === stopLoading) this.stopLoadingWatch = null;
    };
    let stopWatch;
    let videoReadError;
    const trackVideoError = error => { videoReadError = error; };
    try {
      options.onPlaybackStage?.('opening');
      // Construct/resume synchronously from the caller's gesture as far as possible.
      let audio;
      if (options.browserAudio) {
        this.browserAudio = this.preparedBrowserAudio || { audio: new Audio(options.audioUrl) };
        this.preparedBrowserAudio = null;
        audio = this.browserAudio.audio;
        audio.pause();
      } else {
        // WebKit can route Web Audio as ambient sound, which follows iPhone Silent Mode.
        try {
          const session = globalThis.navigator?.audioSession;
          const previous = session?.type;
          if (previous && previous !== 'playback') {
            session.type = 'playback';
            this.audioSessionOverride = { session, previous };
          }
        } catch {
          // The browser's default routing still works if this optional API is unavailable.
        }
        audio = this.audio = this.preparedAudio || new AudioContext();
        this.preparedAudio = null;
        await audio.resume();
      }
      if (generation !== this.generation) return;
      const { ALL_FORMATS, HLS_FORMATS, AudioBufferSink, CanvasSink, Input, UrlSource } = await loadDecoder();
      if (generation !== this.generation) return;
      // Measure only requests made by the decoder, without buffering the
      // response or retaining request URLs, headers, or media contents.
      const reads = this.reads = new AbortController();
      const monitor = options.monitorDelivery?.(options.fetchFn, reads.signal);
      const fetchMedia = monitor?.fetch ?? options.fetchFn ?? globalThis.fetch;
      let waiting = 0;
      const network = delta => {
        waiting += delta;
        if (generation === this.generation) this.onNetwork(waiting > 0);
      };
      const fetchFn = async (input, init) => {
        const before = performance.now();
        metrics.requests++;
        try {
          const original = init?.signal ?? input?.signal;
          const signal = original ? AbortSignal.any([original, reads.signal]) : reads.signal;
          const response = await resilientRead(fetchMedia, input, init, signal, network);
          metrics.headerWaitMaxMs = Math.max(metrics.headerWaitMaxMs ?? 0, performance.now() - before);
          if (!response.ok) metrics.failedRequests++;
          return response;
        } catch (error) {
          if (error?.name !== 'AbortError' && !init?.signal?.aborted) metrics.failedRequests++;
          throw error;
        }
      };
      const sourceOptions = { getRetryDelay: mediaRetry(options.live), fetchFn, maxCacheSize: rangeCacheBytes };
      primed?.setFetch(fetchFn);
      const input = primed?.input ?? new Input({ formats: options.live ? HLS_FORMATS : ALL_FORMATS, source: new UrlSource(url, sourceOptions) });
      if (!primed) this.inputs.push(input);
      const video = options.audioOnly ? null : await input.getPrimaryVideoTrack();
      if (generation !== this.generation) return;
      options.onPlaybackStage?.('checking');
      if (!options.audioOnly && (!video || !(await video.canDecode()))) throw codecError('video');
      let audioInput = primed?.audioInput ?? input;
      if (generation !== this.generation) return;
      if (options.audioUrl && !options.browserAudio && !primed) {
        audioInput = new Input({ formats: ALL_FORMATS, source: new UrlSource(options.audioUrl, sourceOptions) });
        this.inputs.push(audioInput);
      }
      const selectedAudio = Number.isInteger(options.audioOrdinal);
      const track = options.browserAudio ? null : selectedAudio
        ? (await audioInput.getAudioTracks())[options.audioOrdinal] : await audioInput.getPrimaryAudioTrack();
      if (selectedAudio && !track) throw codecError('audio');
      if (options.audioUrl && !options.browserAudio && !track) throw new Error('The separate audio stream has no audio track.');
      if (track && !(await track.canDecode())) throw codecError('audio');
      if (options.audioOnly && !track) throw codecError('audio');
      const videoOrigin = video ? await video.getFirstTimestamp() : 0;
      const audioFirst = track ? await track.getFirstTimestamp() : 0;
      const audioOrigin = track ? audioTimelineOrigin(videoOrigin, audioFirst, Boolean(options.audioUrl || options.audioOnly)) : 0;
      if (options.live) {
        const known = await video.getDurationFromMetadata({ skipLiveWait: true });
        const refresh = await video.getLiveRefreshInterval();
        if (!Number.isFinite(known) || !Number.isFinite(refresh)) throw new Error('Live stream is not ready yet.');
        this.duration = 0;
        this.position = Math.max(0, known - videoOrigin - 2 * refresh);
        if (options.elapsedOffset) {
          // A reloaded rolling playlist starts at a new time origin.
          this.options = options = { ...options, elapsedOffset: Math.max(0,
            options.elapsedOffset + 1.2 + captureReserve - this.position) };
        }
      } else this.duration = options.duration || await input.getDurationFromMetadata() || await input.computeDuration();
      if (generation !== this.generation) return;
      metrics.audioOutput = options.browserAudio ? 'Browser audio' : track ? 'Web Audio' : null;
      options.onPlaybackStage?.('buffering');
      const start = tail ? target : this.position;
      const videoSink = () => new CanvasSink(video, { fit: 'contain', poolSize: 4,
        decoderOptions: { hardwareAcceleration: metrics.hardwareAcceleration } });
      const sink = video && videoSink();
      const directVideo = sink && options.youtubeDirect && !options.live;
      const frames = directVideo ? new YouTubeFrames(sink, videoOrigin, start, error => {
        if (generation !== this.generation || hardwareAcceleration !== 'prefer-hardware' ||
            !videoDecoderErrors.has(error?.name)) return;
        metrics.hardwareAcceleration = 'no-preference';
        this.options = options = { ...this.options, useBrowserDecoderDefault: true };
        return videoSink();
      }) : sink?.canvases(videoOrigin + start);
      const decoded = track ? new AudioBufferSink(track).buffers(audioOrigin + start) : null;
      const audioBuffers = decoded && options.jellyfinHls && start > 0
        ? bufferJellyfinSeek(decoded, reads.signal, publicJellyfinReserve(options) || 4) : decoded;
      const firstFrame = frames?.next().catch(error => { trackVideoError(error); throw error; });
      const [first, firstAudio] = await Promise.all([firstFrame, audioBuffers?.next()]);
      if (generation !== this.generation) return;
      if (first?.done) throw new Error('No video frames could be decoded.');
      if (track && firstAudio.done && (options.audioOnly || start === 0)) throw new Error('No audio could be decoded at this position.');
      const segments = normalizeSegments(options.sponsors, this.duration || Infinity);
      if (options.browserAudio) {
        try {
          audio.currentTime = start;
          await audio.play();
        } catch {
          if (generation === this.generation) return this.retryWithWebAudio(generation);
          return;
        }
        if (generation !== this.generation) return;
        audio.muted = false;
        audio.onerror = () => this.retryWithWebAudio(generation);
        // Native playback has no Web Audio buffer completions. Its media
        // events can still arrive while the tab's frame timer is throttled.
        audio.addEventListener('timeupdate', () => {
          if (generation !== this.generation || !globalThis.document?.hidden || audio.paused) return;
          if (audio.currentTime >= this.videoWakeAt) this.wakeVideoClock?.();
          this.syncOnDemandTime();
        }, { signal: reads.signal });
      }
      stopLoading();
      const reserve = initialReserve(captureReserve, options.backgroundEnabled, globalThis.document?.hidden,
        this.stableCapture, metrics);
      if (options.live) {
        this.stableCapture = false;
        metrics.reserveSeconds = reserve;
        // Show the decoded preview while accumulating the full audio reserve.
        this.canvas.width = first.value.canvas.width;
        this.canvas.height = first.value.canvas.height;
        this.ctx.drawImage(first.value.canvas, 0, 0);
      }
      const base = options.browserAudio ? start : tail ? Math.max(tail.end, audio.currentTime + 0.02)
        : audio.currentTime + (options.live ? 1.2 + reserve : 0.4);
      this.base = base - (tail?.seconds ?? 0);
      this.start = start - (tail?.seconds ?? 0);
      this.playing = true;
      this.onState('playing');
      options.onPlaybackStage?.('playing');
      if (options.skipFrom !== undefined) {
        this.options = { ...options, skipFrom: undefined };
        this.onSkip('Skipped sponsor segment.');
      }
      let tailClock;
      const clock = () => {
        if (!options.browserAudio || !audio.ended) return audio.currentTime;
        tailClock ??= performance.now();
        return audio.currentTime + (performance.now() - tailClock) / 1000;
      };
      const progress = new PlaybackProgress(performance.now(), clock(), options.stallMs ?? (options.live ? 30_000 : 20_000));
      let paintedUntil = start;
      let recoveringAt;
      let retriedDecoder = false;
      if (directVideo) {
        this.recoverVideo = (returning = false) => {
          if (generation !== this.generation || !this.playing || recoveringAt !== undefined) return false;
          if (!returning && retriedDecoder) return false;
          this.syncOnDemandTime();
          if (this.position - paintedUntil < 1 || this.duration - this.position < 0.5) return false;
          // Allow a short decoding lead. Keep the canvas and the original
          // audio clock running until the replacement frame is due.
          recoveringAt = this.position;
          retriedDecoder = true;
          frames.restart(recoveringAt + 0.35);
          progress.resetFrameQuality();
          if (progress.pending.has('video')) progress.pending.set('video', performance.now());
          return true;
        };
      }
      let hiddenClock;
      let retriedResume = false;
      const watch = setInterval(() => {
        if (generation !== this.generation) return;
        const now = performance.now();
        const current = clock();
        const hidden = Boolean(globalThis.document?.hidden);
        if (hidden) this.syncOnDemandTime();
        // Browser audio is the video clock too. A hidden tab normally skips
        // stall detection, so recover a stopped clock separately. An explicit
        // player pause, navigation or stop always retires this generation.
        if (hidden && !audio.ended && !audio.error) {
          if (!hiddenClock || Math.abs(current - hiddenClock.time) >= 0.01) {
            hiddenClock = { time: current, since: now };
          }
          const suspended = options.browserAudio ? audio.paused : audio.state === 'suspended';
          if (!suspended) retriedResume = false;
          if (suspended && !retriedResume) {
            retriedResume = true;
            if (options.browserAudio) audio.play().catch(() => this.retryWithWebAudio(generation));
            else audio.resume().catch(() => {});
          }
          if (options.browserAudio && now - hiddenClock.since >= 6000) {
            // Retry once on the alternate output from the last video position.
            // Web Audio never switches back automatically.
            void this.retryWithWebAudio(generation);
            return;
          }
        } else {
          hiddenClock = undefined;
          retriedResume = false;
        }
        if (options.live) {
          this.stableCapture = now - metrics.openedAt > 60000 && !metrics.failedRequests &&
            metrics.headerWaitMaxMs < 500 && metrics.audioEnd - current >= 2;
        }
        // A single overdue timer after sleep is not proof of a stalled reader.
        const starved = hidden && track && audioStarved(metrics, now, current, progress.pending.has('audio'), audio.state);
        metrics.starvedTicks = starved ? (metrics.starvedTicks || 0) + 1 : 0;
        if (metrics.starvedTicks >= 2) {
          if (!options.retriedAudio) {
            const elapsedOffset = options.live ? this.consumedCaptureTime() + current - metrics.audioEnd : 0;
            this.retainAudio();
            void this.play(url, { ...this.options, elapsedOffset, retriedAudio: true, startAt: options.live ? 0 : Math.max(start, start + metrics.audioEnd - base),
              backgroundEnabled: true, startupMs: undefined });
          } else {
            this.fail(Object.assign(new Error('Background audio delivery stopped.'), { code: 'PLAYBACK_MEDIA_STALLED' }), generation);
          }
          return;
        }
        if (monitor && metrics.firstFrameMs !== null) {
          const action = monitor.delivery.action(this.getDiagnostics(now).audioAheadMs, hidden,
            this.duration - this.position, options.adaptOnLateFrames, options.canSwitchVersion);
          if (action === 'limit') {
            if (!metrics.deliveryWarning) options.onDeliveryLimit?.();
            metrics.deliveryWarning = true;
          } else if (action) {
            this.syncOnDemandTime();
            this.fail(Object.assign(new Error('Slow media delivery.'), {
              code: action === 'lighter' ? 'JELLYFIN_SOURCE_SLOW' : 'PLAYBACK_MEDIA_STALLED',
            }), generation);
            return;
          }
        }
        const stalled = progress.check(now, current, !hidden);
        if (!stalled) return;
        if (stalled === 'video' && this.recoverVideo?.()) return;
        const reason = stalled === 'clock' ? 'The playback clock stopped advancing.'
          : `The ${stalled} stream stopped delivering data.`;
        const recovery = options.live ? 'Select the video again.' : 'Select Play to retry.';
        this.fail(Object.assign(new Error(`${reason} ${recovery}`), {
          code: stalled === 'clock' ? 'PLAYBACK_CLOCK_STALLED' : 'PLAYBACK_MEDIA_STALLED',
        }), generation);
      }, 1000);
      stopWatch = this.stopPlaybackWatch = () => clearInterval(watch);
      const audioDone = track && !firstAudio.done
        ? this.scheduleAudio(progress.read('audio', firstAudio.value, audioBuffers), audioOrigin, start, base, generation)
            .catch(error => this.fail(error, generation))
        : null;
      let frameEnd = start;
      let nextTimelineUpdate = 0;
      if (options.audioOnly) {
        this.onFirstFrame();
        let finished = false;
        void audioDone.then(() => { finished = true; });
        while (generation === this.generation && (!finished || clock() < metrics.audioEnd)) {
          this.position = start + Math.max(0, Math.min(clock(), metrics.audioEnd ?? base) - base);
          const skip = this.skipSponsors && segmentAt(segments, this.position);
          if (skip && skip.segment[1] + 0.25 < this.duration) {
            return this.seek(skip.segment[1] + 0.05, this.position);
          }
          this.onTime(this.position, this.duration);
          await delay(timelineUpdateIntervalMs);
        }
        frameEnd = this.position;
      } else for await (const frame of progress.read('video', first.value, frames, wait => {
        metrics.frameWaitMaxMs = Math.max(metrics.frameWaitMaxMs ?? 0, wait);
      }, trackVideoError)) {
        if (generation !== this.generation) break;
        const time = Math.max(0, frame.timestamp - videoOrigin);
        await this.waitForClock(clock, base + time - start - 0.02, generation);
        if (generation !== this.generation) break;
        // A timer can still hold the last frame from before a tab switch.
        if (recoveringAt !== undefined && time < recoveringAt - 0.25) continue;
        const segment = this.skipSponsors && time >= start ? segmentAt(segments, time) : null;
        if (segment && segment.segment[1] + 0.25 < this.duration) {
          // Leave this iterator before disposing its input and opening another seek.
          setTimeout(() => {
            if (generation === this.generation) {
              if (this.skipSponsors) void this.seek(segment.segment[1] + 0.05, time);
              else void this.seek(time, undefined, []);
            }
          }, 0);
          return;
        }
        const late = clock() - (base + time - start) >= 0.25;
        // A covered or minimized window can keep reporting hidden even
        // after restore. Paint on the audio clock in either visibility state.
        if (!late) {
          const { width, height } = frame.canvas;
          if (this.canvas.width !== width || this.canvas.height !== height) {
            this.canvas.width = width;
            this.canvas.height = height;
          }
          this.ctx.drawImage(frame.canvas, 0, 0);
          paintedUntil = time + (frame.duration || 0);
          recoveringAt = undefined;
          metrics.framesDrawn++;
          if (metrics.width !== width || metrics.height !== height) {
            metrics.width = width;
            metrics.height = height;
            this.onVideoSize(width, height);
          }
        } else {
          metrics.lateFrames++;
        }
        const now = performance.now();
        if (!late) {
          this.recordFrameGap(now);
          if (metrics.firstFrameMs === null) {
            metrics.firstFrameMs = now - metrics.openedAt;
            this.onFirstFrame();
          }
        }
        // Late video frames can arrive after the audio heartbeat advanced
        // the hidden playhead. Only a new seek may move it backwards.
        this.position = options.live ? time : Math.max(this.position, time);
        if (!late) options.onCaptionTime?.(time);
        if (options.adaptOnLateFrames && progress.recordFrame(now, late, !globalThis.document?.hidden)) {
          if (this.recoverVideo?.()) continue;
          throw Object.assign(new Error('Video could not keep up with the playback clock.'), {
            code: 'PLAYBACK_MEDIA_STALLED',
          });
        }
        if (now >= nextTimelineUpdate) {
          nextTimelineUpdate = now + timelineUpdateIntervalMs;
          this.onTime(this.position, this.duration);
        }
        frameEnd = time + (frame.duration || 0);
      }
      if (generation !== this.generation) return;
      this.recoverVideo = undefined;
      const audioEnd = await audioDone;
      const nativeAudioEnd = options.browserAudio && Number.isFinite(audio.duration) ? audio.duration : 0;
      await this.waitForClock(clock, Math.max(base + frameEnd - start, audioEnd ?? 0, nativeAudioEnd), generation);
      if (generation !== this.generation) return;
      this.recordFrameGap(performance.now(), true);
      ++this.generation;
      this.playing = false;
      this.ended = true;
      if (this.keepForNext()) this.retainAudio();
      else this.discardPreparedAudio();
      this.cleanup();
      this.position = this.duration || frameEnd;
      this.onTime(this.position, this.duration);
      this.onState('ended', true);
    } catch (error) {
      if (generation === this.generation && metrics.hardwareAcceleration === 'prefer-hardware' &&
          error === videoReadError && videoDecoderErrors.has(error?.name)) {
        const remaining = this.playing ? undefined : startupMs - (performance.now() - metrics.openedAt);
        if (remaining === undefined || remaining > 0) {
          this.retainAudio();
          if (this.browserAudio) {
            this.preparedBrowserAudio = this.browserAudio;
            this.browserAudio = null;
          }
          return this.play(url, { ...this.options, startAt: this.position, startupMs: remaining, useBrowserDecoderDefault: true });
        }
      }
      this.fail(error, generation);
    } finally {
      stopLoading();
      stopWatch?.();
    }
  }
  retryWithWebAudio(generation) {
    if (generation !== this.generation || !this.options?.browserAudio) return;
    this.syncOnDemandTime();
    return this.play(this.url, { ...this.options, browserAudio: false, startAt: this.position });
  }
  async scheduleAudio(buffers, origin, start, base, generation) {
    let audioEnd = base;
    const live = this.options?.live;
    // YouTube's VOD audio segments are about six seconds long. Schedule
    // beyond the segment boundary before the tab can go into the background.
    const reserve = this.options?.youtubeHls ? 8 : publicJellyfinReserve(this.options);
    for await (const item of buffers) {
      if (generation !== this.generation) break;
      const relative = item.timestamp - origin;
      while (generation === this.generation &&
          base + relative - start > this.audio.currentTime + Math.max(reserve, audioHorizon(live, globalThis.document?.hidden))) {
        // A queued timer may already be throttled on a tab switch. Allow
        // visibilitychange to resume the scheduler in the same event turn.
        await new Promise(resolve => {
          const wake = this.wakeAudioScheduler = () => {
            clearTimeout(timer);
            this.wakeAudioScheduler = undefined;
            resolve();
          };
          const timer = setTimeout(wake, 50);
        });
      }
      if (generation !== this.generation) break;
      const target = base + relative - start;
      // AAC packet timestamps from PulseAudio jitter slightly around the
      // sample boundary. Join adjacent buffers without masking real gaps.
      const when = live && relative >= start && Math.abs(target - audioEnd) < 0.002
        ? audioEnd : target;
      // Repeated or overlapping live packets must not mix with audio already
      // scheduled for the same interval. Keep only the unplayed suffix.
      const begin = Math.max(base, when, this.audio.currentTime, live ? audioEnd : base);
      const offset = Math.max(0, start - relative, begin - when);
      if (live && offset > 0 && item.buffer.duration - offset < 1e-9) continue;
      if (offset >= item.buffer.duration) continue;
      const node = this.audio.createBufferSource();
      node.buffer = item.buffer;
      this.nodes.add(node);
      node.onended = () => {
        this.releaseAudioNode(node);
        if (generation !== this.generation || !globalThis.document?.hidden || !this.audio) return;
        // Chrome can defer page timers while Web Audio still delivers
        // buffer completions. Only nudge an overdue wait, never restart
        // playback or advance the clock past audio actually consumed.
        const now = this.audio.currentTime;
        if (now >= this.videoWakeAt) this.wakeVideoClock?.();
        // A pending decoder read can outlast the tab's progress timer too.
        // Keep direct YouTube history close to the consumed audio clock.
        if (this.options?.youtubeDirect && !this.options.audioOnly && start + now - base > this.position + 0.5) {
          this.syncOnDemandTime();
        }
        if (audioEnd - now < Math.max(reserve, audioHorizon(live, true)) - 1) {
          this.wakeAudioScheduler?.();
        }
      };
      node.connect(this.audio.destination);
      const stats = this.metrics;
      if (stats.audioBuffers && begin - audioEnd > 0.010) {
        stats.audioGaps++;
        stats.maxAudioGapMs = Math.max(stats.maxAudioGapMs, (begin - audioEnd) * 1000);
      }
      stats.audioBuffers = (stats.audioBuffers ?? 0) + 1;
      if (hasSignal(item.buffer, offset)) stats.activeBuffers = (stats.activeBuffers ?? 0) + 1;
      // A buffer that straddles a seek must begin on the new playback
      // clock, even when its original timestamp predates the seek.
      node.start(begin, offset);
      audioEnd = Math.max(audioEnd, begin + item.buffer.duration - offset);
      this.metrics.audioEnd = audioEnd;
      this.metrics.lastAudioAt = performance.now();
    }
    return audioEnd;
  }
  recordFrameGap(now, closing = false) {
    const metrics = this.metrics;
    if (!metrics) return;
    if (globalThis.document?.hidden) {
      metrics.lastDrawAt = null;
      return;
    }
    if (metrics.lastDrawAt != null) {
      const gap = now - metrics.lastDrawAt;
      if (!closing || gap >= longFrameGapMs) {
        metrics.drawElapsedMs += gap;
        if (!closing) metrics.drawIntervals++;
        metrics.longestFrameGapMs = Math.max(metrics.longestFrameGapMs ?? 0, gap);
        if (gap >= longFrameGapMs) metrics.longFrameGaps++;
      }
    }
    metrics.lastDrawAt = closing ? null : now;
  }
  getDiagnostics(now = performance.now()) {
    if (!this.metrics) return null;
    const { firstFrameMs, frameWaitMaxMs, framesDrawn, lateFrames, width, height, audioEnd, audioOutput, hardwareAcceleration,
      lastDrawAt, longestFrameGapMs, longFrameGaps, drawElapsedMs, drawIntervals } = this.metrics;
    const currentGap = this.playing && !globalThis.document?.hidden && lastDrawAt != null ? now - lastDrawAt : 0;
    const gapInProgress = currentGap >= longFrameGapMs;
    const drawWindowMs = drawElapsedMs + (gapInProgress ? currentGap : 0);
    const drawFps = drawWindowMs >= 1000 ? drawIntervals * 1000 / drawWindowMs : null;
    let audioAheadMs = null;
    if (this.audio && audioEnd !== null) {
      audioAheadMs = Math.max(0, (audioEnd - this.audio.currentTime) * 1000);
    } else if (this.browserAudio && audioOutput === 'Browser audio') {
      const { buffered, currentTime } = this.browserAudio.audio;
      audioAheadMs = 0;
      for (let index = 0; index < buffered.length; index++) {
        if (buffered.start(index) <= currentTime && currentTime <= buffered.end(index)) {
          audioAheadMs = (buffered.end(index) - currentTime) * 1000;
          break;
        }
      }
    }
    return { firstFrameMs, frameWaitMaxMs, framesDrawn, lateFrames, drawWindowMs, drawFps, width, height, audioAheadMs, audioOutput, hardwareAcceleration,
      audioBuffers: this.metrics.audioBuffers ?? 0, activeBuffers: this.metrics.activeBuffers ?? 0,
      audioGaps: this.metrics.audioGaps ?? 0, maxAudioGapMs: this.metrics.maxAudioGapMs ?? 0,
      requests: this.metrics.requests ?? 0, failedRequests: this.metrics.failedRequests ?? 0,
      headerWaitMaxMs: this.metrics.headerWaitMaxMs ?? null,
      longestFrameGapMs: gapInProgress ? Math.max(longestFrameGapMs ?? 0, currentGap) : longestFrameGapMs,
      longFrameGaps: longFrameGaps + Number(gapInProgress) };
  }
  async waitForClock(clock, target, generation) {
    while (generation === this.generation) {
      const remaining = (target - clock()) * 1000;
      if (remaining <= 0) return;
      // A delayed timer can leave every frame late, even after switching
      // back. Audio completions provide a second wake-up before the 250 ms
      // late-frame threshold. The normal timer still handles silent video.
      await new Promise(resolve => {
        this.videoWakeAt = target + 0.12;
        const wake = this.wakeVideoClock = () => {
          clearTimeout(timer);
          this.wakeVideoClock = this.videoWakeAt = undefined;
          resolve();
        };
        const timer = setTimeout(wake, Math.min(250, remaining));
      });
    }
  }
  fail(error, generation) {
    if (generation !== this.generation) return;
    if (this.options?.youtubeDirect) this.syncOnDemandTime();
    if (this.options?.live) {
      this.stableCapture = false;
      this.position = this.consumedCaptureTime() - (this.options.elapsedOffset || 0);
    }
    if (this.playing) this.recordFrameGap(performance.now(), true);
    ++this.generation;
    this.playing = false;
    const fallback = this.options?.skipFrom;
    if (fallback !== undefined) {
      this.onSkipFailure();
      void this.seek(fallback, undefined, []);
      return;
    }
    if (this.options?.preserveAudioOnError) this.retainAudio();
    this.cleanup();
    this.onState('error');
    this.onError(['YOUTUBE_MEDIA_REJECTED', 'JELLYFIN_MEDIA_GONE', 'JELLYFIN_AUTH_REQUIRED'].includes(error?.code) ? error
      : error instanceof Error && /fetching/i.test(error.message)
        ? new Error('The media stream could not be fetched. Try again.') : error);
  }
  finishCapture() {
    if (!this.options?.live || !this.playing) return;
    ++this.generation;
    this.playing = false;
    this.ended = true;
    if (this.keepForNext()) this.retainAudio();
    else this.discardPreparedAudio();
    this.cleanup();
    this.onState('ended', true);
  }
  syncOnDemandTime() {
    if (!this.playing || this.options?.live || !this.duration) return;
    // A running context can advance through silence. Never report audio
    // beyond the last scheduled sample, even if decoding is far behind.
    const clock = this.browserAudio?.audio?.currentTime ?? (this.audio && this.metrics?.audioEnd != null
      ? Math.min(this.audio.currentTime, this.metrics.audioEnd) : undefined);
    if (!Number.isFinite(clock)) return;
    const consumed = Math.min(this.duration, this.start + Math.max(0, clock - this.base));
    if (consumed > this.position) {
      this.position = consumed;
      this.onTime(consumed, this.duration);
    }
  }
  consumedCaptureTime() {
    // Video decoding may be catching up after timer throttling. Use the
    // scheduled audio timeline, capped at the last delivered sample.
    if (this.options?.live && this.audio && this.metrics?.audioEnd != null && this.playing) {
      return (this.options.elapsedOffset || 0) + this.start +
        Math.max(0, Math.min(this.audio.currentTime, this.metrics.audioEnd) - this.base);
    }
    return (this.options?.elapsedOffset || 0) + this.position;
  }
  async pause() {
    if (!this.url) return;
    if (this.options?.youtubeDirect) this.syncOnDemandTime();
    if (this.playing) this.recordFrameGap(performance.now(), true);
    ++this.generation;
    this.playing = false;
    this.paused = true;
    this.cleanup();
    this.onTime(this.position, this.duration);
    this.onState('paused');
  }
  resume() {
    if (!this.url) return;
    if (this.options.browserAudio) this.prepareBrowserAudio();
    return this.play(this.url, { ...this.options, skipFrom: undefined, startupMs: undefined, startAt: this.ended ? 0 : this.position });
  }
  disableSponsorSkips() {
    this.skipSponsors = false;
    if (!this.options) return;
    const fallback = this.options.skipFrom;
    this.options = { ...this.options, sponsors: [] };
    if (fallback !== undefined && !this.playing) void this.seek(fallback, undefined, []);
  }
  seek(time, skipFrom, sponsors = this.options?.sponsors) {
    if (!this.url || !Number.isFinite(time)) return;
    const target = Math.max(0, Math.min(this.duration || time, time));
    if (skipFrom === undefined && this.duration > 0 && target === this.duration) {
      ++this.generation;
      this.playing = this.paused = false;
      this.ended = true;
      this.discardPreparedAudio();
      this.cleanup();
      this.position = target;
      this.onTime(target, this.duration);
      this.onState('ended');
      return;
    }
    if (skipFrom === undefined && this.paused) {
      this.ended = false;
      this.position = target;
      this.onTime(target, this.duration);
      return;
    }
    this.retainAudio();
    if (this.browserAudio) {
      this.preparedBrowserAudio = this.browserAudio;
      this.browserAudio = null;
    } else if (this.options.browserAudio && !this.preparedBrowserAudio) {
      this.prepareBrowserAudio();
    }
    return this.play(this.url, { ...this.options, sponsors, skipFrom, startupMs: skipFrom === undefined ? undefined : 8000, startAt: target });
  }
  retainAudio() {
    if (this.preparedAudio || !this.audio || this.audio.state === 'closed') return;
    this.preparedAudio = this.audio;
    this.audio = null;
  }
  releaseAudioNode(node) {
    this.nodes.delete(node);
    node.onended = null;
    node.disconnect();
  }
  async stop({ keepAudio = false } = {}) {
    if (this.playing) this.recordFrameGap(performance.now(), true);
    ++this.generation;
    this.playing = false;
    this.paused = this.ended = false;
    this.url = null;
    this.options = null;
    if (keepAudio) this.retainAudio();
    else this.discardPreparedAudio();
    this.cleanup();
    this.onState('stopped');
  }
  cleanup() {
    this.recoverVideo = undefined;
    this.wakeVideoClock?.();
    this.wakeAudioScheduler?.();
    this.reads?.abort();
    this.reads = null;
    this.onNetwork(false);
    this.stopLoadingWatch?.();
    this.stopPlaybackWatch?.();
    this.stopPlaybackWatch = null;
    const audio = this.audio;
    this.audio = null;
    this.releaseBrowserAudio(this.browserAudio);
    this.browserAudio = null;
    for (const node of this.nodes) {
      this.releaseAudioNode(node);
      try { node.stop(); } catch {}
    }
    for (const input of this.inputs.splice(0)) input.dispose();
    if (audio && audio.state !== 'closed') audio.close().catch(() => {});
    const override = this.audioSessionOverride;
    this.audioSessionOverride = null;
    if (override) {
      try {
        if (override.session.type === 'playback') override.session.type = override.previous;
      } catch {
        // Some clients become unavailable while the page is being dismissed.
      }
    }
  }
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function codecError(track) {
  return Object.assign(new Error('This browser cannot decode the ' + track + ' track.'), {
    code: 'UNSUPPORTED_MEDIA_CODEC', track,
  });
}
