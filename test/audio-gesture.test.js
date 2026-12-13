import test from 'node:test';
import assert from 'node:assert/strict';
import { CanvasPlayer } from '../src/player/canvas-player.js';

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
    width: 640, height: 360, audioAheadMs: 500, audioOutput: 'Web Audio', hardwareAcceleration: 'prefer-hardware',
  });
  stats.framesDrawn = 0;
  player.audio = null;
  assert.equal(player.getDiagnostics().framesDrawn, 8);
  assert.equal(player.getDiagnostics().audioAheadMs, null);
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
