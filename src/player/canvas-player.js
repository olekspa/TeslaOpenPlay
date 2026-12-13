import { normalizeSegments, segmentAt } from './sponsors.js';
import { audioTimelineOrigin } from './timeline.js';
import { PlaybackProgress } from './playback-progress.js';

const rangeCacheBytes = 16 * 1024 * 1024;
const timelineUpdateIntervalMs = 250;
const longFrameGapMs = 250;
const videoDecoderErrors = new Set(['NotSupportedError', 'OperationError', 'EncodingError']);

let decoderModule;
function loadDecoder() {
  return decoderModule ??= import('mediabunny')
    .then(({ ALL_FORMATS, HLS_FORMATS, AudioBufferSink, CanvasSink, Input, UrlSource }) =>
      ({ ALL_FORMATS, HLS_FORMATS, AudioBufferSink, CanvasSink, Input, UrlSource }))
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
  async play(url, options = {}) {
    const generation = ++this.generation;
    const hardwareAcceleration = options.useBrowserDecoderDefault ? 'no-preference' : 'prefer-hardware';
    const metrics = this.metrics = {
      openedAt: performance.now(), firstFrameMs: null, frameWaitMaxMs: null,
      lastDrawAt: null, longestFrameGapMs: null, longFrameGaps: 0,
      drawIntervals: 0, drawElapsedMs: 0, requests: 0, failedRequests: 0, headerWaitMaxMs: null,
      framesDrawn: 0, lateFrames: 0, width: 0, height: 0, audioEnd: null, audioOutput: null,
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
    this.cleanup();
    this.onState('loading');
    if (generation !== this.generation) return;
    const startupMs = options.startupMs ?? 45000;
    const loadingTimer = setTimeout(() => this.fail(new Error('Playback took too long to load. Try the video again.'), generation), startupMs);
    const stopLoading = this.stopLoadingWatch = () => {
      clearTimeout(loadingTimer);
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
      const retry = (attempt, error) => !['YOUTUBE_MEDIA_REJECTED', 'JELLYFIN_MEDIA_GONE', 'JELLYFIN_AUTH_REQUIRED'].includes(error?.code) &&
        attempt < (options.live ? 5 : 2) ? Math.min(2.5, 0.5 * (attempt + 1)) : null;
      // Measure only requests made by the decoder, without buffering the
      // response or retaining request URLs, headers, or media contents.
      const fetchMedia = options.fetchFn || globalThis.fetch;
      const fetchFn = async (input, init) => {
        const before = performance.now();
        metrics.requests++;
        try {
          const response = await fetchMedia(input, init);
          metrics.headerWaitMaxMs = Math.max(metrics.headerWaitMaxMs ?? 0, performance.now() - before);
          if (!response.ok) metrics.failedRequests++;
          return response;
        } catch (error) {
          if (error?.name !== 'AbortError' && !init?.signal?.aborted) metrics.failedRequests++;
          throw error;
        }
      };
      const sourceOptions = { getRetryDelay: retry, fetchFn, maxCacheSize: rangeCacheBytes };
      const input = new Input({ formats: options.live ? HLS_FORMATS : ALL_FORMATS, source: new UrlSource(url, sourceOptions) });
      this.inputs.push(input);
      const video = await input.getPrimaryVideoTrack();
      if (generation !== this.generation) return;
      options.onPlaybackStage?.('checking');
      if (!video || !(await video.canDecode())) throw codecError('video');
      let audioInput = input;
      if (generation !== this.generation) return;
      if (options.audioUrl && !options.browserAudio) {
        audioInput = new Input({ formats: ALL_FORMATS, source: new UrlSource(options.audioUrl, sourceOptions) });
        this.inputs.push(audioInput);
      }
      const track = options.browserAudio ? null : await audioInput.getPrimaryAudioTrack();
      if (options.audioUrl && !options.browserAudio && !track) throw new Error('The separate audio stream has no audio track.');
      if (track && !(await track.canDecode())) throw codecError('audio');
      const videoOrigin = await video.getFirstTimestamp();
      const audioFirst = track ? await track.getFirstTimestamp() : 0;
      const audioOrigin = track ? audioTimelineOrigin(videoOrigin, audioFirst, Boolean(options.audioUrl)) : 0;
      if (options.live) {
        const known = await video.getDurationFromMetadata({ skipLiveWait: true });
        const refresh = await video.getLiveRefreshInterval();
        if (!Number.isFinite(known) || !Number.isFinite(refresh)) throw new Error('Live stream is not ready yet.');
        this.duration = 0;
        this.position = Math.max(0, known - videoOrigin - 2 * refresh);
      } else this.duration = options.duration || await input.getDurationFromMetadata() || await input.computeDuration();
      if (generation !== this.generation) return;
      metrics.audioOutput = options.browserAudio ? 'Browser audio' : track ? 'Web Audio' : null;
      options.onPlaybackStage?.('buffering');
      const start = this.position;
      const sink = new CanvasSink(video, { fit: 'contain', poolSize: 4, decoderOptions: { hardwareAcceleration } });
      const frames = sink.canvases(videoOrigin + start);
      const audioBuffers = track ? new AudioBufferSink(track).buffers(audioOrigin + start) : null;
      const firstFrame = frames.next().catch(error => { trackVideoError(error); throw error; });
      const [first, firstAudio] = await Promise.all([firstFrame, audioBuffers?.next()]);
      if (generation !== this.generation) return;
      if (first.done) throw new Error('No video frames could be decoded.');
      if (track && firstAudio.done && start === 0) throw new Error('No audio could be decoded at this position.');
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
      }
      stopLoading();
      const base = options.browserAudio ? start : audio.currentTime + 0.4;
      this.base = base; this.start = start; this.playing = true;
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
      const watch = setInterval(() => {
        if (generation !== this.generation) return;
        const stalled = progress.check(performance.now(), clock(), !globalThis.document?.hidden);
        if (!stalled) return;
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
      for await (const frame of progress.read('video', first.value, frames, wait => {
        metrics.frameWaitMaxMs = Math.max(metrics.frameWaitMaxMs ?? 0, wait);
      }, trackVideoError)) {
        if (generation !== this.generation) break;
        const time = Math.max(0, frame.timestamp - videoOrigin);
        await this.waitForClock(clock, base + time - start - 0.02, generation);
        if (generation !== this.generation) break;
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
        if (!late) {
          const { width, height } = frame.canvas;
          if (this.canvas.width !== width || this.canvas.height !== height) {
            this.canvas.width = width;
            this.canvas.height = height;
          }
          this.ctx.drawImage(frame.canvas, 0, 0);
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
        this.position = time;
        if (options.adaptOnLateFrames && progress.recordFrame(now, late, !globalThis.document?.hidden)) {
          throw Object.assign(new Error('Video could not keep up with the playback clock.'), {
            code: 'PLAYBACK_MEDIA_STALLED',
          });
        }
        if (now >= nextTimelineUpdate) {
          nextTimelineUpdate = now + timelineUpdateIntervalMs;
          this.onTime(time, this.duration);
        }
        frameEnd = time + (frame.duration || 0);
      }
      if (generation !== this.generation) return;
      const audioEnd = await audioDone;
      const nativeAudioEnd = options.browserAudio && Number.isFinite(audio.duration) ? audio.duration : 0;
      await this.waitForClock(clock, Math.max(base + frameEnd - start, audioEnd ?? 0, nativeAudioEnd), generation);
      if (generation !== this.generation) return;
      this.recordFrameGap(performance.now(), true);
      ++this.generation;
      this.playing = false;
      this.ended = true;
      this.discardPreparedAudio();
      this.cleanup();
      this.position = this.duration || frameEnd;
      this.onTime(this.position, this.duration);
      this.onState('ended');
    } catch (error) {
      if (generation === this.generation && hardwareAcceleration === 'prefer-hardware' &&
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
    return this.play(this.url, { ...this.options, browserAudio: false, startAt: this.position });
  }
  async scheduleAudio(buffers, origin, start, base, generation) {
    let audioEnd = base;
    for await (const item of buffers) {
      if (generation !== this.generation) break;
      const relative = item.timestamp - origin;
      while (generation === this.generation && base + relative - start > this.audio.currentTime + 2) await delay(50);
      if (generation !== this.generation) break;
      const when = base + relative - start;
      const offset = Math.max(0, start - relative, this.audio.currentTime - when);
      if (offset >= item.buffer.duration) continue;
      const node = this.audio.createBufferSource();
      node.buffer = item.buffer;
      this.nodes.add(node);
      node.onended = () => this.releaseAudioNode(node);
      node.connect(this.audio.destination);
      // A buffer that straddles a seek must begin on the new playback
      // clock, even when its original timestamp predates the seek.
      const begin = Math.max(base, when, this.audio.currentTime);
      node.start(begin, offset);
      audioEnd = Math.max(audioEnd, begin + item.buffer.duration - offset);
      this.metrics.audioEnd = audioEnd;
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
      requests: this.metrics.requests ?? 0, failedRequests: this.metrics.failedRequests ?? 0,
      headerWaitMaxMs: this.metrics.headerWaitMaxMs ?? null,
      longestFrameGapMs: gapInProgress ? Math.max(longestFrameGapMs ?? 0, currentGap) : longestFrameGapMs,
      longFrameGaps: longFrameGaps + Number(gapInProgress) };
  }
  async waitForClock(clock, target, generation) {
    while (generation === this.generation) {
      const remaining = (target - clock()) * 1000;
      if (remaining <= 0) return;
      await delay(Math.min(250, remaining));
    }
  }
  fail(error, generation) {
    if (generation !== this.generation) return;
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
    this.onError(error?.code === 'YOUTUBE_MEDIA_REJECTED' ? error
      : error instanceof Error && /fetching/i.test(error.message)
        ? new Error('The media stream could not be fetched. Try again.') : error);
  }
  async pause() {
    if (!this.url) return;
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
