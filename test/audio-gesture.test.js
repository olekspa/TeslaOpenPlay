import test from 'node:test';
import assert from 'node:assert/strict';
import { initialReserve, audioHorizon, audioStarved, CanvasPlayer, captureReserveSeconds, publicJellyfinReserve } from '../src/player/canvas-player.js';

test('Firefox recovery can carry only queued audio before the last confirmed source position', () => {
  for (const [limit, queued, kept] of [[10, 8, 2.5], [1, 5, 1], [10, 1.25, 1.25], [0, 5, 0]]) {
    const player = new CanvasPlayer({ getContext: () => ({}) });
    const context = { currentTime: 25, state: 'running' };
    Object.assign(player, { playing: true, options: { live: true }, audio: context, metrics: { audioEnd: 25 + queued } });
    const stopped = [];
    const node = { stop: at => stopped.push(at) };
    player.nodes.add(node);
    const tail = player.takeCaptureTail(limit);
    assert.equal(tail?.seconds ?? 0, kept);
    assert.equal(player.preparedAudio, context);
    assert.deepEqual(stopped, kept ? [25 + kept] : []);
    assert.ok(kept ? tail.nodes.has(node) && !player.nodes.has(node) : player.nodes.has(node));
  }
});

test('Pause during Firefox recovery saves only the sound consumed and cancels the pending decoder', async () => {
  const ready = Promise.withResolvers();
  const states = [];
  const player = new CanvasPlayer({ getContext: () => ({}) }, { onState: state => states.push(state) });
  const audio = { currentTime: 20, state: 'running', resume: () => ready.promise, close: async () => {} };
  Object.assign(player, { playing: true, options: { live: true }, audio, metrics: { audioEnd: 27 } });
  const stopped = [];
  player.nodes.add({ stop: at => stopped.push(at), disconnect() {} });
  const pending = player.play('/new', { youtubeDirect: true, startAt: 40, duration: 240, captureTail: 6 });
  assert.equal(player.playing, true);
  assert.equal(player.position, 40);
  audio.currentTime += 0.75;
  await player.pause();
  ready.resolve();
  await pending;
  assert.deepEqual(states, ['playing', 'paused']);
  assert.deepEqual(stopped, [22.5, undefined]);
  assert.equal(player.position, 40.75);
  assert.equal(player.options.captureTail, 0);
});

test('an exhausted capture buffer exposes loading if the new decoder is still pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers();
  const states = [];
  const player = new CanvasPlayer({ getContext: () => ({}) }, { onState: state => states.push(state) });
  const audio = { currentTime: 20, state: 'running', resume: () => ready.promise, close: async () => {} };
  Object.assign(player, { playing: true, options: { live: true }, audio, metrics: { audioEnd: 21 } });
  const pending = player.play('/new', { youtubeDirect: true, startAt: 40, duration: 240, captureTail: 6 });
  audio.currentTime = 21;
  t.mock.timers.tick(1000);
  assert.deepEqual(states, ['playing', 'loading']);
  assert.equal(player.playing, false);
  assert.equal(player.position, 41);
  await player.stop();
  ready.resolve();
  await pending;
  t.mock.timers.tick(60000);
  assert.deepEqual(states, ['playing', 'loading', 'stopped']);
});

test('playback diagnostics expose timing and scheduled audio, without retaining mutable output', () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  assert.equal(player.getDiagnostics(), null);
  player.metrics = {
    firstFrameMs: 425, frameWaitMaxMs: 18, framesDrawn: 8, lateFrames: 2,
    lastDrawAt: null, longestFrameGapMs: null, longFrameGaps: 0,
    drawElapsedMs: 2000, drawIntervals: 7,
    width: 640, height: 360, audioEnd: 12, audioOutput: 'Web Audio', hardwareAcceleration: 'prefer-hardware',
  };
  player.url = '/media/private';
  player.audio = { currentTime: 11.5 };
  const stats = player.getDiagnostics();
  assert.deepEqual(stats, {
    firstFrameMs: 425, frameWaitMaxMs: 18, framesDrawn: 8, lateFrames: 2,
    longestFrameGapMs: null, longFrameGaps: 0,
    drawWindowMs: 2000, drawFps: 3.5,
    requests: 0, failedRequests: 0, headerWaitMaxMs: null,
    audioBuffers: 0, activeBuffers: 0, audioGaps: 0, maxAudioGapMs: 0,
    width: 640, height: 360, audioAheadMs: 500, audioOutput: 'Web Audio', hardwareAcceleration: 'prefer-hardware',
  });
  stats.framesDrawn = 0;
  player.audio = null;
  assert.equal(player.getDiagnostics().framesDrawn, 8);
  assert.equal(player.getDiagnostics().audioAheadMs, null);
});

test('quiet packets, signal activity and gaps in the audio schedule are separate measurements', async () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  player.audio = { currentTime: 0, createBufferSource: () => ({ connect() {}, start() {} }) };
  player.metrics = { audioBuffers: 0, activeBuffers: 0, audioGaps: 0, maxAudioGapMs: 0 };
  const packet = (timestamp, level) => ({ timestamp, buffer: {
    getChannelData: channel => Float32Array.of(channel === 1 ? level : 0),
    duration: 0.25, sampleRate: 48000, numberOfChannels: 2,
  } });
  await player.scheduleAudio([packet(0, 0), packet(0.25, 0), packet(0.5, 0.1), packet(0.8, 0)],
    0, 0, 0, player.generation);
  const stats = player.getDiagnostics();
  assert.equal(stats.audioBuffers, 4);
  assert.equal(stats.activeBuffers, 1);
  assert.equal(stats.audioGaps, 1);
  assert.equal(Math.round(stats.maxAudioGapMs), 50);
});

test('seeking into an audio buffer aligns the trimmed sample with the video clock', async () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  const starts = [];
  player.metrics = {};
  player.audio = { currentTime: 10, createBufferSource: () => ({
    connect() {}, start(when, offset) { starts.push([when, offset]); },
  }) };
  const end = await player.scheduleAudio([
    { timestamp: 4.875, buffer: { duration: .25 } },
    { timestamp: 5.125, buffer: { duration: .25 } },
  ], 0, 5, 10.5, player.generation);
  assert.deepEqual(starts, [[10.5, .125], [10.625, 0]]);
  assert.equal(end, 10.875);
});

test('canvas gap diagnostics include an in-progress gap and stop counting when playback stops', async () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  const now = performance.now();
  player.metrics = { lastDrawAt: null, longestFrameGapMs: null, longFrameGaps: 0, drawElapsedMs: 0, drawIntervals: 0 };
  player.url = '/playback-check';
  player.playing = true;
  player.recordFrameGap(now - 900);
  player.recordFrameGap(now - 867);
  player.recordFrameGap(now - 350);
  const inProgress = player.getDiagnostics(now);
  assert.equal(Math.round(inProgress.longestFrameGapMs), 517);
  assert.equal(inProgress.longFrameGaps, 2);
  await player.pause();
  const paused = player.getDiagnostics(now + 10000);
  assert.equal(paused.longFrameGaps, 2);
  assert.equal(Math.round(paused.longestFrameGapMs), 517);
});

test('canvas draw rate includes stalls and freezes when playback stops', () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  player.metrics = { lastDrawAt: null, longestFrameGapMs: null, longFrameGaps: 0, drawElapsedMs: 0, drawIntervals: 0 };
  player.playing = true;
  player.recordFrameGap(0);
  assert.equal(player.getDiagnostics(750).drawFps, null);
  for (let frame = 1; frame <= 60; frame++) player.recordFrameGap(frame * 100 / 3);
  assert.equal(player.getDiagnostics(2000).drawWindowMs, 2000);
  assert.equal(player.getDiagnostics(2000).drawFps, 30);
  assert.equal(player.getDiagnostics(3000).drawWindowMs, 3000);
  assert.equal(player.getDiagnostics(3000).drawFps, 20);
  player.recordFrameGap(3000, true);
  player.playing = false;
  assert.equal(player.getDiagnostics(10_000).drawWindowMs, 3000);
  assert.equal(player.getDiagnostics(10_000).drawFps, 20);
});

test('audio is prepared synchronously on selection and released on stop', async t => {
  const previous = globalThis.AudioContext;
  const instances = [];
  globalThis.AudioContext = class {
    constructor() { this.state = 'suspended'; this.resumes = 0; instances.push(this); }
    resume() { this.resumes++; this.state = 'running'; return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
  };
  t.after(() => { globalThis.AudioContext = previous; });
  const player = new CanvasPlayer({ getContext: () => ({}) });
  player.prepareAudio();
  assert.equal(instances.length, 1);
  assert.equal(instances[0].resumes, 1);
  assert.equal(instances[0].state, 'running');
  player.prepareAudio();
  assert.equal(instances.length, 1);
  player.url = '/capture/index.m3u8';
  player.options = { live: true };
  await player.stop();
  assert.equal(instances[0].state, 'closed');
  assert.equal(player.preparedAudio, null);
  assert.equal(player.url, null);
  let reopened = false;
  player.play = () => { reopened = true; };
  player.resume();
  assert.equal(reopened, false);
});

test('a rejected sponsor seek resumes at the original position with skips disabled', () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  player.url = '/video';
  player.duration = 60;
  player.options = { skipFrom: 12, sponsors: [{ segment: [12, 18] }] };
  let retry;
  player.play = (url, options) => { retry = { url, options }; };
  player.fail(new Error('Seek did not load'), player.generation);
  assert.equal(retry.url, '/video');
  assert.equal(retry.options.startAt, 12);
  assert.deepEqual(retry.options.sponsors, []);
  assert.equal(retry.options.skipFrom, undefined);
});

test('Stop returns even when the browser has not finished closing audio', async () => {
  let state;
  const player = new CanvasPlayer({ getContext: () => ({}) }, { onState: value => { state = value; } });
  player.audio = { state: 'running', close: () => new Promise(() => {}) };
  await player.stop();
  assert.equal(state, 'stopped');
  assert.equal(player.audio, null);
});

test('finished and stopped audio sources detach even when reusing the AudioContext', async () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  const sources = [];
  const context = player.audio = {
    state: 'running', currentTime: 0, destination: {},
    createBufferSource() {
      const source = {
        connected: false, stopped: false,
        connect() { this.connected = true; },
        disconnect() { this.connected = false; },
        start() {},
        stop() { this.stopped = true; },
      };
      sources.push(source);
      return source;
    },
  };
  player.metrics = {};
  const buffer = { duration: 0.5 };
  await player.scheduleAudio([{ timestamp: 0, buffer }, { timestamp: 0.5, buffer }], 0, 0, 0, player.generation);
  const [ended, queued] = sources;
  assert.equal(ended.connected, true);
  assert.equal(queued.connected, true);
  ended.onended();
  assert.equal(ended.connected, false);
  assert.equal(ended.onended, null);
  assert.equal(player.nodes.size, 1);

  await player.stop({ keepAudio: true });
  assert.equal(player.preparedAudio, context);
  assert.equal(queued.connected, false);
  assert.equal(queued.stopped, true);
  assert.equal(queued.onended, null);
  assert.equal(ended.stopped, false);
  assert.equal(player.nodes.size, 0);
});

test('Stop releases the startup watchdog while audio resume is still pending', async t => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  let resume;
  player.preparedAudio = {
    state: 'suspended', resume: () => new Promise(resolve => { resume = resolve; }),
    close: async () => {},
  };
  const opening = player.play('/video');
  assert.equal(typeof player.stopLoadingWatch, 'function');
  await player.stop();
  assert.equal(player.stopLoadingWatch, null);
  assert.equal(cleared.mock.callCount(), 1);
  resume();
  await opening;
});

test('Web Audio requests the media session and restores it on pause and stop', async t => {
  let type = 'ambient';
  const changes = [];
  const session = {
    get type() { return type; },
    set type(value) { changes.push(value); type = value; },
  };
  t.mock.getter(globalThis, 'navigator', () => ({ audioSession: session }));
  const player = new CanvasPlayer({ getContext: () => ({}) });
  const open = () => {
    let finishResume;
    player.preparedAudio = {
      state: 'suspended',
      resume() {
        assert.equal(session.type, 'playback');
        return new Promise(resolve => { finishResume = resolve; });
      },
      close: async () => {},
    };
    return [player.play('/video'), () => finishResume()];
  };
  const [first, finishFirst] = open();
  await player.pause();
  assert.equal(session.type, 'ambient');
  const [second, finishSecond] = open();
  finishFirst();
  await first;
  assert.equal(session.type, 'playback');
  await player.stop();
  finishSecond();
  await second;
  assert.deepEqual(changes, ['playback', 'ambient', 'playback', 'ambient']);
});

test('Web Audio still starts if the browser refuses the media session request', async t => {
  t.mock.getter(globalThis, 'navigator', () => ({
    audioSession: {
      get type() { return 'auto'; },
      set type(_value) { throw new Error('Unavailable'); },
    },
  }));
  const player = new CanvasPlayer({ getContext: () => ({}) });
  let finishResume;
  player.preparedAudio = {
    state: 'suspended',
    resume: () => new Promise(resolve => { finishResume = resolve; }),
    close: async () => {},
  };
  const opening = player.play('/video');
  assert.equal(typeof finishResume, 'function');
  await player.stop();
  finishResume();
  await opening;
});

test('native audio errors retry Web Audio at the last canvas position', () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  player.url = '/video';
  player.options = { audioUrl: '/audio', browserAudio: true };
  player.position = 14.5;
  let retry;
  player.play = (url, options) => { retry = { url, options }; };
  player.retryWithWebAudio(player.generation - 1);
  assert.equal(retry, undefined);
  player.retryWithWebAudio(player.generation);
  assert.deepEqual(retry, {
    url: '/video', options: { audioUrl: '/audio', browserAudio: false, startAt: 14.5 },
  });
});
test('live AAC joins tiny timestamp jitter but preserves a real gap', async () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  player.options = { live: true };
  player.metrics = {};
  const starts = [];
  player.audio = { currentTime: 0, destination: {}, createBufferSource: () => ({
    connect() {}, start(when) { starts.push(when); },
  }) };
  const buffers = [0, 0.0215, 0.0424, 0.09].map(timestamp => ({ timestamp, buffer: { duration: 0.021 } }));
  await player.scheduleAudio(buffers, 0, 0, 1, player.generation);
  assert.deepEqual(starts.map(time => Math.round(time * 1000)), [1000, 1021, 1042, 1090]);
});

test('changing output while paused preserves the playhead and waits for Play', () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  Object.assign(player, { paused: true, position: 28, url: '/video', options: { audioUrl: '/audio', browserAudio: true } });
  player.prepareAudio = player.prepareBrowserAudio = player.play = () => assert.fail('unexpected playback');
  player.switchAudioOutput();
  assert.equal(player.options.browserAudio, false);
  assert.equal(player.position, 28);
  assert.equal(player.paused, true);
});

test('Jellyfin recovery codes survive a decoder fetching error', () => {
  let received;
  const player = new CanvasPlayer({ getContext: () => ({}) }, { onError: e => { received = e; } });
  player.fail(Object.assign(new Error('Error fetching segment'), { code: 'JELLYFIN_MEDIA_GONE' }), player.generation);
  assert.equal(received.code, 'JELLYFIN_MEDIA_GONE');
});

test('only public transcoded Jellyfin with background playback enabled needs the extra reserve', () => {
  const options = { jellyfinHls: true, backgroundEnabled: true };
  const site = new URL('https://media.example.ts.net:10000/');
  assert.equal(publicJellyfinReserve(options, site), 10);
  assert.equal(publicJellyfinReserve({ ...options, backgroundEnabled: false }, site), 0);
  assert.equal(publicJellyfinReserve({ jellyfinHls: false }, site), 0);
  assert.equal(publicJellyfinReserve({ live: true }, site), 0);
  assert.equal(publicJellyfinReserve(options, new URL('https://media.example.ts.net:8444/')), 0);
  assert.equal(publicJellyfinReserve(options, new URL('https://example.org:10000/')), 0);
});

test('hidden on-demand playback extends scheduled audio without altering live capture reserves', () => {
  for (const reserve of [4, 10]) {
    assert.equal(audioHorizon(true, true, reserve), 4 + reserve);
    assert.equal(audioHorizon(true, false, reserve), 4 + reserve);
    assert.equal(audioHorizon(false, true, reserve), 12);
    assert.equal(audioHorizon(false, false, reserve), 2);
  }
});

test('a tab switch can wake a waiting scheduler before its throttled timer fires', async t => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  const starts = [];
  const original = globalThis.document;
  globalThis.document = { hidden: false };
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  player.metrics = {};
  player.audio = { currentTime: 0, async close() {}, createBufferSource: () => ({
    connect() {}, disconnect() {}, start(when) { starts.push(when); },
  }) };
  const pending = player.scheduleAudio([3, 6, 13].map(timestamp => ({ timestamp, buffer: { duration: 0.1 } })),
    0, 0, 0, player.generation);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(starts, []);
  document.hidden = true;
  player.wakeAudioScheduler();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(starts, [3, 6]);
  await player.stop();
  await pending;
  assert.equal(player.wakeAudioScheduler, undefined);
  assert.deepEqual(starts, [3, 6]);
});

test('hidden audio completions wake overdue frame and audio waits and stop retires both', async t => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  const original = globalThis.document;
  globalThis.document = { hidden: true };
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  const starts = [];
  player.metrics = {};
  const audio = player.audio = { currentTime: 0, async close() {}, createBufferSource: () => ({
    connect() {}, disconnect() {}, stop() {}, start(when) { starts.push(when); },
  }) };
  const generation = player.generation;
  const packets = [0, 1, 2, 12.5, 24].map(timestamp => ({ timestamp, buffer: { duration: 1 } }));
  const schedule = player.scheduleAudio(packets, 0, 0, 0, generation);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(starts, [0, 1, 2]);
  let ready = false;
  const frame = player.waitForClock(() => audio.currentTime, 1.95, generation).then(() => { ready = true; });
  const [early, due] = [...player.nodes];
  audio.currentTime = 1;
  early.onended();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  assert.deepEqual(starts, [0, 1, 2, 12.5]);
  audio.currentTime = 2.1;
  due.onended();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, true);
  await frame;
  const pending = player.waitForClock(() => audio.currentTime, 5, generation);
  await player.stop();
  await Promise.all([pending, schedule]);
  assert.equal(player.wakeAudioScheduler, undefined);
  assert.equal(player.wakeVideoClock, undefined);
  assert.deepEqual(starts, [0, 1, 2, 12.5]);
});

test('hidden VOD time follows consumed audio when video lags and never counts future or missing audio', () => {
  const times = [];
  const player = new CanvasPlayer({ getContext: () => ({}) }, { onTime: t => times.push(t) });
  Object.assign(player, { playing: true, position: 12, duration: 60, start: 10, base: 1,
    audio: { currentTime: 15 }, metrics: { audioEnd: 25 } });
  player.syncOnDemandTime();
  assert.equal(player.position, 24);
  player.audio.currentTime = 40;
  player.syncOnDemandTime();
  assert.equal(player.position, 34);
  player.options = { live: true };
  player.metrics.audioEnd = 58;
  player.syncOnDemandTime();
  player.options.live = false;
  player.playing = false;
  player.syncOnDemandTime();
  assert.deepEqual(times, [24, 34]);
});

test('extra capture buffering is confined to the public Funnel endpoint', () => {
  assert.equal(captureReserveSeconds(new URL('https://media.example.ts.net:10000/')), 10);
  assert.equal(captureReserveSeconds(new URL('https://local.example.ts.net:8444/')), 4);
  assert.equal(captureReserveSeconds(new URL('http://127.0.0.1:18787/')), 4);
});

test('live playback skips duplicate packets and trims only the overlapping samples', async () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  player.options = { live: true };
  player.metrics = {};
  const scheduled = [];
  player.audio = { currentTime: 0, destination: {}, createBufferSource: () => ({
    connect() {},
    start(when, offset) { scheduled.push([when, offset].map(t => Math.round(t * 1000))); },
  }) };
  const packets = [0, 0.02, 0.02, 0.035, 0.055, 0.10].map(timestamp =>
    ({ timestamp, buffer: { duration: 0.02 } }));
  await player.scheduleAudio(packets, 0, 0, 1, player.generation);
  assert.deepEqual(scheduled, [[1000, 0], [1020, 0], [1040, 5], [1055, 0], [1100, 0]]);
});

test('fast start requires foreground opt-out, prior stability and healthy current requests', () => {
  const good = { failedRequests: 0, headerWaitMaxMs: 200 };
  for (const normal of [4, 10]) {
    for (const enabled of [true, undefined]) assert.equal(initialReserve(normal, enabled, false, true, good), normal);
    assert.equal(initialReserve(normal, false, true, true, good), normal);
    assert.equal(initialReserve(normal, false, false, false, good), normal);
    assert.equal(initialReserve(normal, false, false, true, { ...good, failedRequests: 1 }), normal);
    assert.equal(initialReserve(normal, false, false, true, good), normal - 2);
  }
});

test('starvation requires exhausted scheduled audio and an outstanding stalled read', () => {
  const metrics = { audioEnd: 14, lastAudioAt: 100 };
  assert.equal(audioStarved(metrics, 15000, 16, true, 'running'), true);
  assert.equal(audioStarved(metrics, 15000, 12, true, 'running'), false);
  assert.equal(audioStarved(metrics, 15000, 16, false, 'running'), false);
  assert.equal(audioStarved(metrics, 15000, 16, true, 'suspended'), false);
  assert.equal(audioStarved(metrics, 5000, 16, true, 'running'), false);
});

test('capture bookmarks follow consumed audio, never the buffered end or a lagging canvas', () => {
  const player = new CanvasPlayer({ getContext: () => ({}) });
  Object.assign(player, { options: { live: true }, playing: true, base: 11.2,
    start: 2, audio: { currentTime: 21.2 }, position: 8, metrics: { audioEnd: 30 } });
  assert.equal(player.consumedCaptureTime(), 12);
  player.audio.currentTime = 35;
  assert.equal(player.consumedCaptureTime(), 20.8);
});
