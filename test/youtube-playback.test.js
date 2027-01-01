import test from 'node:test';
import assert from 'node:assert/strict';
import { autoQuality, viewerPosition, captureError, fetchYouTubeMedia, YouTubePlayback } from '../src/player/youtube-playback.js';

const first = { id: 'abcdefghijk', title: 'First video' };
const second = { id: 'lmnopqrstuv', title: 'Second video' };
const rejected = () => Object.assign(new Error('Media refused'), { code: 'YOUTUBE_MEDIA_REJECTED' });
const stalled = () => Object.assign(new Error('Media stalled'), { code: 'PLAYBACK_MEDIA_STALLED' });

function fixture({ resolve, open, available = true, start, captureStop, captureLease, positionConfirmed = true } = {}) {
  const calls = [];
  const messages = [];
  const player = {
    position: 0,
    async stop(options) { calls.push(['player:stop', options]); },
    async pause() { calls.push(['player:pause']); },
  };
  let requests = 0;
  const playback = new YouTubePlayback({
    player,
    async api(url, options) {
      if (url.includes('/sponsors/')) return { segments: [{ segment: [1, 2], category: 'sponsor' }] };
      requests++;
      calls.push(['resolve', url.split('/').at(-1)]);
      return resolve ? resolve(options, url) : { streamUrl: '/media/' + requests, duration: 100 };
    },
    capture: {
      available: async () => available,
      async open(item, at) { calls.push(['capture:open', item.id, at]); await open?.(); },
      async play(id, at) { calls.push(['capture:play', id, at]); return { sourcePlaying: true, positionConfirmed }; },
      async start(id, signal, quality) { calls.push(['capture:start', quality]); await start?.(); return captureLease; },
      async stop(lease, options) {
        calls.push(lease ? ['capture:stop', lease, options] : ['capture:stop']);
        return captureStop ? captureStop() : { sourcePaused: true };
      },
    },
    begin: (title, url, options) => calls.push(['begin', url, options]),
    message: text => messages.push(text),
    update() {},
  });
  return { playback, player, calls, messages };
}

test('direct playback is selected even when capture is available', async () => {
  const { playback, calls } = fixture();
  await playback.select(first);
  assert.equal(playback.mode, 'direct');
  assert.deepEqual(calls.map(call => call[0]), ['player:stop', 'resolve', 'begin']);
  assert.deepEqual(calls.at(-1)[2].sponsors, [{ segment: [1, 2], category: 'sponsor' }]);
  assert.ok(calls.at(-1)[2].startupMs <= 18_000);
  assert.equal(calls.at(-1)[2].browserAudio, false);
});

test('disabling sponsor skips during a lookup survives a stream refresh', async () => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { playback, calls } = fixture({ resolve() { started.resolve(); return pending.promise; } });
  const selection = playback.select(first);
  await started.promise;
  playback.disableSponsorSkips();
  pending.resolve({ streamUrl: '/media/fixture', duration: 100 });
  await selection;
  assert.deepEqual(calls.at(-1)[2].sponsors, []);
  playback.markFrame();
  assert.equal(playback.handlePlayerError(rejected()), true);
  await playback.pending;
  assert.deepEqual(calls.filter(([action]) => action === 'begin').map(call => call[2].sponsors), [[], []]);
});

test('YouTube cancels a superseded selection and waits for the previous activity to release', async () => {
  const { playback, calls } = fixture();
  const cleanup = Promise.withResolvers();
  const firstSelection = playback.select(first, { previousRelease: cleanup.promise });
  const secondSelection = playback.select(second, { previousRelease: cleanup.promise });
  assert.equal(calls.filter(call => call[0] === 'player:stop').length, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.some(call => call[0] === 'resolve'), false);
  cleanup.resolve();
  await Promise.all([firstSelection, secondSelection]);
  assert.deepEqual(calls.filter(call => call[0] === 'resolve'), [['resolve', second.id]]);
});

test('an unconfirmed Firefox stop blocks a new activity until retried', async () => {
  let paused = false;
  const { playback } = fixture({ captureStop: () => ({ sourcePaused: paused }) });
  await playback.select(first, { firefox: true });
  assert.equal(playback.mode, 'capture');
  await assert.rejects(playback.replace(null, true, { requireIdle: true }), /could not be confirmed paused/);
  assert.equal(playback.sourceOwned, true);
  paused = true;
  await playback.replace(null, true, { requireIdle: true });
  assert.equal(playback.sourceOwned, false);
});

test('bandwidth saver reaches both direct lookup and Firefox fallback', async () => {
  const { playback, calls } = fixture({ resolve: () => { throw new Error('Direct source unavailable'); } });
  await playback.select(first, { quality: '480p30' });
  assert.ok(calls.some(call => call[0] === 'resolve' && call[1] === first.id + '?quality=480'));
  assert.ok(calls.some(call => call[0] === 'capture:start' && call[1] === '480p30'));
});

test('reopening direct YouTube at 480p keeps the requested position', async () => {
  const { playback, calls } = fixture();
  await playback.select(first, { quality: '480p30', position: 27.5 });
  assert.ok(calls.some(call => call[0] === 'resolve' && call[1] === first.id + '?quality=480'));
  assert.equal(calls.find(call => call[0] === 'begin')[2].startAt, 27.5);
});

test('separate YouTube audio starts with native browser output', async () => {
  const { playback, calls } = fixture({
    resolve: () => ({ streamUrl: '/video', audioUrl: '/audio', duration: 100 }),
  });
  await playback.select(first);
  assert.equal(calls.at(-1)[2].browserAudio, true);
});

test('a busy YouTube resolver preserves the retry message without starting Firefox', async () => {
  const { playback, calls, messages } = fixture({
    resolve() { throw Object.assign(new Error('YouTube is busy. Try again shortly.'), { status: 503 }); },
  });
  await playback.select(first);
  assert.equal(playback.mode, 'failed');
  assert.equal(messages.at(-1), 'YouTube is busy. Try again shortly.');
  assert.ok(!calls.some(call => call[0] === 'capture:open'));
});

test('resolver failure falls back once, and capture playback failure cleans it up', async () => {
  const { playback, calls } = fixture({ resolve() { throw new Error('No usable source'); } });
  await playback.select(first);
  assert.equal(playback.mode, 'capture');
  assert.equal(calls.at(-1)[1], '/capture/index.m3u8');
  assert.ok(playback.handlePlayerError(new Error('Playlist failed')));
  await playback.pending;
  assert.equal(playback.mode, 'failed');
  assert.equal(calls.filter(call => call[0] === 'capture:open').length, 1);
  assert.equal(calls.at(-1)[0], 'capture:stop');
});

test('rejected media refreshes only once and passes the last position to fallback', async () => {
  const { playback, player, calls, messages } = fixture({ positionConfirmed: false });
  await playback.select(first);
  playback.markFrame();
  player.position = 37.5;
  assert.ok(playback.handlePlayerError(rejected()));
  await playback.pending;
  assert.equal(calls.at(-1)[1], '/media/2');
  assert.equal(calls.at(-1)[2].startAt, 37.5);
  assert.ok(playback.handlePlayerError(rejected()));
  await playback.pending;
  assert.deepEqual(calls.find(call => call[0] === 'capture:open'), ['capture:open', first.id, 37.5]);
  assert.equal(calls.filter(call => call[0] === 'resolve').length, 2);
  assert.match(messages.at(-1), /resume position could not be confirmed/);
});

test('mid-play congestion does not start capture, and unavailable capture preserves direct errors', async () => {
  const { playback, calls, messages } = fixture({ available: false });
  await playback.select(first);
  playback.markFrame();
  assert.equal(playback.handlePlayerError(new Error('Network stalled')), false);
  assert.ok(playback.handlePlayerError(rejected()));
  await playback.pending;
  assert.ok(playback.handlePlayerError(rejected()));
  await playback.pending;
  assert.equal(playback.mode, 'failed');
  assert.equal(messages.at(-1), 'Media refused');
  assert.equal(calls.some(call => call[0] === 'capture:open'), false);
});

test('a stalled HD stream switches once at the current position and keeps the cap for refresh', async () => {
  const { playback, player, calls } = fixture({
    resolve: (options, url) => ({ streamUrl: '/fixture', height: url.includes('quality=480') ? 480 : 720 }),
  });
  await playback.select(first);
  playback.markFrame();
  player.position = 27;
  assert.equal(playback.handlePlayerError(Object.assign(new Error('Paused clock'), { code: 'PLAYBACK_CLOCK_STALLED' })), false);
  assert.equal(playback.handlePlayerError(stalled()), true);
  await playback.pending;
  assert.equal(calls.at(-2)[1], first.id + '?quality=480');
  assert.equal(calls.at(-1)[2].startAt, 27);
  assert.equal(playback.handlePlayerError(stalled()), false);
  assert.equal(playback.handlePlayerError(rejected()), true);
  await playback.pending;
  assert.equal(calls.at(-2)[1], first.id + '?quality=480');
  assert.ok(!calls.some(call => call[0] === 'capture:open'));
});

test('a failed automatic downgrade preserves direct mode without starting capture', async () => {
  const { playback, calls, messages } = fixture({
    resolve(options, url) {
      if (url.includes('quality=480')) throw new Error('Fixture has no compatible source');
      return { streamUrl: '/fixture', height: 720 };
    },
  });
  await playback.select(first);
  playback.markFrame();
  assert.equal(playback.handlePlayerError(stalled()), true);
  await playback.pending;
  assert.equal(playback.mode, 'direct');
  assert.match(messages.at(-1), /Could not switch/);
  assert.ok(!calls.some(call => call[0] === 'capture:open'));
});

test('a refused downgrade reopens the current grants once without another lookup or switching to Firefox', async () => {
  const { playback, player, calls } = fixture({
    resolve(_, url) {
      if (url.includes('quality=480')) throw new Error('Unavailable');
      return { streamUrl: '/existing', audioUrl: '/audio', height: 1080 };
    },
  });
  await playback.select(first);
  playback.markFrame();
  Object.assign(player, { position: 127.6, url: '/existing', options: calls.at(-1)[2] });
  assert.equal(playback.handlePlayerError(stalled()), true);
  await playback.pending;
  const [action, url, options] = calls.at(-1);
  assert.deepEqual([action, url, options.audioUrl, options.startAt], ['begin', '/existing', '/audio', 127.6]);
  assert.equal(playback.handlePlayerError(stalled()), false);
  assert.equal(calls.filter(call => call[0] === 'resolve').length, 2);
  assert.ok(!calls.some(call => call[0] === 'capture:open'));
});

test('a failed Firefox readiness check releases the newly issued lease rather than a later capture', async () => {
  const { playback, calls } = fixture({ captureLease: 'new-lease' });
  playback.capture.waitUntilReady = async () => { throw new Error('Status unavailable'); };
  await playback.select(first, { firefox: true });
  assert.equal(playback.mode, 'failed');
  assert.deepEqual(calls.at(-1), ['capture:stop', 'new-lease', undefined]);
  assert.equal(playback.sourceOwned, false);
  assert.ok(!calls.some(call => call[0] === 'begin'));
});

test('Stop waits for a late capture start and cleans up without starting the canvas', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { playback, calls } = fixture({
    resolve() { throw new Error('Media refused'); },
    start() { started.resolve(); return finish.promise; },
  });
  const selected = playback.select(first);
  await started.promise;
  const stopped = playback.stop();
  finish.resolve();
  await Promise.all([selected, stopped]);
  assert.equal(playback.mode, 'idle');
  assert.equal(calls.at(-1)[0], 'capture:stop');
  assert.equal(calls.some(call => call[0] === 'begin'), false);
});

test('a replacement waits for late Firefox navigation and cleanup before taking over', async () => {
  const opened = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { playback, calls } = fixture({ open() { opened.resolve(); return finish.promise; } });
  const selected = playback.select(first, { firefox: true });
  await opened.promise;
  const next = playback.select(second);
  finish.resolve();
  await Promise.all([selected, next]);
  assert.equal(playback.mode, 'direct');
  assert.deepEqual(calls.slice(-3).map(call => call[0]), ['capture:stop', 'resolve', 'begin']);
  assert.equal(calls.some(call => call[0] === 'capture:play'), false);
});

test('known live video starts capture without resolving VOD media', async () => {
  const { playback, calls } = fixture();
  await playback.select({ ...first, live: true });
  assert.equal(playback.mode, 'capture');
  assert.equal(calls.some(call => call[0] === 'resolve'), false);
});

test('media fetch labels expired opaque URLs and preserves normal range responses', async t => {
  t.mock.method(globalThis, 'fetch', async url => new Response(null, { status: url.endsWith('expired') ? 404 : 206 }));
  await assert.rejects(fetchYouTubeMedia('/media/expired'), { code: 'YOUTUBE_MEDIA_REJECTED' });
  assert.equal((await fetchYouTubeMedia('/media/video')).status, 206);
});


test('page exit pauses direct playback and leaves the started session resumable', async () => {
  const { playback, player, calls } = fixture();
  await playback.select(first);
  playback.markFrame();
  player.playing = true;
  const session = playback.session;
  playback.suspendForPageHide();
  assert.equal(playback.session, session);
  assert.equal(session.controller.signal.aborted, false);
  assert.equal(calls.at(-1)[0], 'player:pause');
});

test('hiding during a seek pauses an already started direct session before it can restart audio', async () => {
  const { playback, player, calls } = fixture();
  await playback.select(first);
  playback.markFrame();
  player.playing = false;
  playback.suspendForPageHide();
  assert.equal(calls.at(-1)[0], 'player:pause');
  player.paused = true;
  playback.suspendForPageHide();
  assert.equal(calls.filter(call => call[0] === 'player:pause').length, 1);
});

test('page exit cancels a pending direct lookup', async () => {
  const started = Promise.withResolvers();
  const { playback, calls } = fixture({ resolve(options) {
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      started.resolve();
    });
  } });
  const opening = playback.select(first);
  await started.promise;
  playback.suspendForPageHide();
  await opening;
  assert.equal(playback.mode, 'idle');
  assert.ok(!calls.some(call => call[0] === 'capture:open'));
});

test('page exit retains the opening lease if the adapter omits the start token', async () => {
  const { playback, calls } = fixture();
  await playback.select(first, { firefox: true });
  assert.equal(playback.mode, 'capture');
  playback.suspendForPageHide();
  assert.equal(playback.mode, 'idle');
  await playback.stop();
  assert.equal(playback.sourceOwned, false);
  assert.match(calls.find(call => call[0] === 'capture:stop')[1], /^[0-9a-f]{32}$/);
});

test('page exit releases only the established Firefox lease, even when both lifecycle events fire', async () => {
  const lease = 'a'.repeat(32);
  const { playback, calls } = fixture({ captureLease: lease });
  await playback.select(first, { firefox: true });
  assert.equal(playback.mode, 'capture');
  playback.suspendForPageHide();
  playback.suspendForPageHide();
  await playback.pending;
  assert.equal(playback.mode, 'idle');
  assert.equal(playback.sourceOwned, false);
  assert.deepEqual(calls.filter(call => call[0] === 'capture:stop'),
    [['capture:stop', lease, { keepalive: true }]]);
});

test('a failed background stop keeps the lease and delays the next selection until retry succeeds', async () => {
  const lease = 'a'.repeat(32);
  const background = Promise.withResolvers();
  const retry = Promise.withResolvers();
  const retrying = Promise.withResolvers();
  let stops = 0;
  const { playback, calls } = fixture({ captureLease: lease, captureStop() {
    if (++stops === 1) return background.promise;
    retrying.resolve();
    return retry.promise;
  } });
  await playback.select(first, { firefox: true });
  playback.suspendForPageHide();
  playback.suspendForPageHide();
  const next = playback.select(second);
  assert.equal(stops, 1);
  background.reject(new Error('Connection dropped'));
  await retrying.promise;
  assert.equal(playback.sourceOwned, true);
  assert.equal(playback.captureLease, lease);
  assert.ok(!calls.some(call => call[0] === 'resolve'));
  retry.resolve({ sourcePaused: true });
  await next;
  assert.equal(playback.sourceOwned, false);
  assert.equal(playback.mode, 'direct');
  assert.deepEqual(calls.filter(call => call[0] === 'capture:stop'), [
    ['capture:stop', lease, { keepalive: true }], ['capture:stop', lease, undefined],
  ]);
});

test('hiding again cancels a selection waiting for a background stop', async () => {
  const background = Promise.withResolvers();
  const { playback, calls } = fixture({
    captureLease: 'a'.repeat(32), captureStop: () => background.promise,
  });
  await playback.select(first, { firefox: true });
  playback.suspendForPageHide();
  const next = playback.select(second);
  playback.suspendForPageHide();
  background.resolve({ sourcePaused: true });
  await Promise.all([next, playback.pending]);
  assert.equal(playback.mode, 'idle');
  assert.ok(!calls.some(call => call[0] === 'resolve'));
});

test('page exit cancels an opening Firefox source and stops it after its pending command', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { playback, calls } = fixture({ start() { started.resolve(); return finish.promise; } });
  const selected = playback.select(first, { firefox: true });
  await started.promise;
  playback.suspendForPageHide();
  assert.equal(playback.mode, 'idle');
  assert.ok(!calls.some(call => call[0] === 'capture:stop'));
  finish.resolve();
  await Promise.all([selected, playback.pending]);
  assert.equal(playback.sourceOwned, false);
  const cleanup = calls.filter(call => ['capture:stop', 'begin'].includes(call[0]));
  assert.equal(cleanup.length, 1);
  assert.equal(cleanup[0][0], 'capture:stop');
  assert.match(cleanup[0][1], /^[0-9a-f]{32}$/);
  assert.deepEqual(cleanup[0][2], { keepalive: true });
});

test('Firefox recovery preserves consumed time across source, idle and transport errors', async () => {
  for (const reason of ['source-error', 'idle', 'transport']) {
    const { playback, player, calls } = fixture({ captureLease: 'current' });
    player.consumedCaptureTime = () => 12;
    await playback.select(first, { firefox: true, position: 50 });
    playback.session.samples = [{ capture: 8, source: 58 }, { capture: 16, source: 100 }];
    playback.capture.tag = 'mine';
    playback.capture.status = async () => ({ state: reason, tag: 'mine', firefoxFailedAt: 70 });
    if (reason === 'transport') playback.handlePlayerError(new Error('Interrupted'));
    else await playback.checkCapture(playback.session, 'current');
    await playback.pending;
    assert.equal(playback.session.position, 62);
    if (reason === 'source-error') assert.equal(calls.at(-1)[2].startAt, 62);
    else assert.equal(playback.mode, 'failed');
    assert.equal(calls.filter(c => c[0] === 'capture:stop').length, 1);
  }
});

test('a confirmed Firefox reload prepares direct playback before releasing the capture', async () => {
  const pending = Promise.withResolvers();
  const { playback, calls, player } = fixture({ captureLease: 'active', resolve: () => pending.promise });
  await playback.select(first, { firefox: true, quality: '480p30' });
  playback.capture.tag = 'mine';
  playback.capture.status = async () => ({ state: 'ready', tag: 'mine', sourceSeconds: 55, captureSeconds: 52, reloads: 1 });
  player.playing = true;
  let elapsed = 40;
  player.consumedCaptureTime = () => elapsed;
  playback.session.samples = [{ source: 40, capture: 37 }];
  const check = playback.checkCapture(playback.session, 'active');
  await Promise.resolve();
  assert.equal(playback.mode, 'capture');
  assert.match(calls.at(-1)[1], /quality=480&recovery=1/);
  assert.ok(!calls.some(c => c[0] === 'capture:stop'));
  elapsed = 43;
  pending.resolve({ streamUrl: '/recovered', height: 480, hls: true });
  await check;
  assert.equal(playback.mode, 'direct');
  const [begin, release] = calls.slice(-2);
  assert.deepEqual(begin.slice(0, 2), ['begin', '/recovered']);
  assert.equal(begin[2].startAt, 46);
  assert.equal(begin[2].captureTail, 9);
  assert.equal(begin[2].browserAudio, false);
  assert.deepEqual(release, ['capture:stop', 'active', undefined]);
  assert.equal(calls.filter(c => c[0] === 'resolve').length, 1);
});

test('Firefox keeps playing while replacement media opens and rechecks the lease before switching', async () => {
  for (const action of ['ready', 'changed', 'pause', 'unavailable']) {
    const { playback, calls, player } = fixture({ captureLease: 'active' });
    await playback.select(first, { firefox: true });
    playback.capture.tag = 'mine';
    let tag = 'mine';
    playback.capture.status = async () => ({ state: 'ready', tag, sourceSeconds: 55, captureSeconds: 55, reloads: 1 });
    player.playing = true;
    let elapsed = 44;
    player.consumedCaptureTime = () => elapsed;
    const opening = Promise.withResolvers();
    const media = Promise.withResolvers();
    let disposed = 0;
    player.prepareYouTubeRecovery = (direct, at, fetchFn, signal) => {
      opening.resolve({ direct, at, fetchFn, signal });
      return media.promise;
    };
    const pending = playback.checkCapture(playback.session, 'active');
    const request = await opening.promise;
    assert.equal(request.direct.streamUrl, '/media/1');
    assert.equal(request.at, 48);
    assert.equal(request.fetchFn, fetchYouTubeMedia);
    assert.equal(playback.mode, 'capture');
    assert.ok(!calls.some(c => c[0] === 'capture:stop'));
    elapsed = 48;
    if (action === 'changed') tag = 'replacement';
    if (action === 'pause') await playback.toggleCapture();
    assert.equal(request.signal.aborted, action === 'pause');
    if (action === 'unavailable') media.reject(new Error('No usable media'));
    else media.resolve({ dispose: () => disposed++ });
    await pending;
    const direct = calls.find(c => c[0] === 'begin' && c[1] === '/media/1');
    if (action === 'ready') {
      assert.equal(direct[2].startAt, 48);
      assert.equal(direct[2].captureTail, 7);
      assert.ok(direct[2].recoveryInputs);
    } else {
      assert.equal(direct, undefined);
      assert.equal(playback.mode, action === 'pause' ? 'capture-paused' : 'capture');
    }
    assert.equal(disposed, action === 'unavailable' ? 0 : 1);
    await playback.stop();
  }
});

test('a pending Firefox repair cannot resume a paused, stopped or replaced selection', async () => {
  for (const action of ['pause', 'stop', 'replace']) {
    let signal;
    const pending = Promise.withResolvers();
    const { playback, player, calls } = fixture({
      captureLease: 'active', resolve: options => { signal = options.signal; return pending.promise; },
    });
    await playback.select(first, { firefox: true });
    playback.capture.tag = 'mine';
    playback.capture.status = async () => ({ state: 'ready', tag: 'mine', sourceSeconds: 60, reloads: 1 });
    player.playing = true;
    const check = playback.checkCapture(playback.session, 'active');
    await Promise.resolve();
    assert.ok(signal && !signal.aborted);
    if (action === 'pause') await playback.toggleCapture();
    if (action === 'stop') await playback.stop();
    if (action === 'replace') await playback.select(second, { firefox: true });
    assert.ok(signal.aborted);
    pending.resolve({ streamUrl: '/stale', height: 480 });
    await check;
    assert.ok(!calls.some(c => c[0] === 'begin' && c[1] === '/stale'));
    assert.equal(playback.mode, { pause: 'capture-paused', stop: 'idle', replace: 'capture' }[action]);
    await playback.stop();
  }
});

test('an unavailable early alternative leaves Firefox playing and avoids duplicate lookups', async () => {
  const { playback, player, calls } = fixture({ captureLease: 'active', resolve() { throw new Error('Unavailable'); } });
  await playback.select(first, { firefox: true });
  player.playing = true;
  playback.capture.tag = 'mine';
  playback.capture.status = async () => ({ state: 'ready', tag: 'mine', reloads: 1 });
  for (let i = 0; i < 2; i++) {
    clearTimeout(playback.healthTimer);
    await playback.checkCapture(playback.session, 'active');
  }
  assert.equal(calls.filter(c => c[0] === 'resolve').length, 1);
  assert.ok(!calls.some(c => c[0] === 'capture:stop'));
  assert.equal(playback.mode, 'capture');
  await playback.stop();
});

test('repeated Firefox errors resume direct media only for the active lease', async () => {
  const { playback, calls } = fixture({ captureLease: 'current' });
  await playback.select(first, { firefox: true });
  await playback.recoverCapture(playback.session, 'stale', 35);
  assert.equal(playback.mode, 'capture');
  await playback.recoverCapture(playback.session, 'current', 60);
  assert.equal(playback.mode, 'direct');
  assert.equal(calls.at(-1)[2].startAt, 60);
  assert.equal(calls.filter(c => c[0] === 'capture:stop').length, 1);
  assert.equal(playback.session.fellBack, true);
});

test('a paused Firefox capture never starts direct media from a delayed check', async () => {
  const { playback } = fixture({ captureLease: 'current' });
  await playback.select(first, { firefox: true });
  await playback.toggleCapture();
  await playback.recoverCapture(playback.session, 'current', 35);
  assert.equal(playback.mode, 'capture-paused');
});

test('failed downgrade restores original quality for subsequent link refresh', async () => {
  const { playback, calls } = fixture({ resolve(_, url) {
    if (url.includes('quality=480')) throw new Error('Unavailable');
    return { streamUrl: '/original', height: 720 };
  } });
  await playback.select(first);
  playback.markFrame();
  playback.handlePlayerError(stalled());
  await playback.pending;
  assert.equal(playback.session.quality, '720p30');
  playback.handlePlayerError(rejected());
  await playback.pending;
  assert.equal(calls.at(-2)[1], first.id);
});

test('a stale capture stop cannot offer resume for another viewer’s source', async () => {
  const { playback } = fixture({ captureLease: 'old', captureStop: () => ({ released: false }) });
  await playback.select(first, { firefox: true });
  await playback.toggleCapture();
  assert.equal(playback.mode, 'failed');
  assert.equal(playback.sourceOwned, false);
});

test('capture failure keeps the actual requested position instead of HLS elapsed time', async () => {
  const { playback, player } = fixture();
  await playback.select(first);
  playback.markFrame();
  player.position = 130;
  playback.handlePlayerError(rejected());
  await playback.pending;
  playback.handlePlayerError(rejected());
  await playback.pending;
  player.position = 3;
  playback.handlePlayerError(new Error('Capture stopped'));
  await playback.pending;
  assert.equal(playback.session.position, 130);
});

test('Firefox readiness belongs to the requesting capture', () => {
  assert.match(captureError({ state: 'ready', tag: 'other' }, 'mine'), /replaced/);
  assert.match(captureError({ state: 'idle' }, 'mine'), /stopped/);
  assert.equal(captureError({ state: 'ready', tag: 'mine' }, 'mine'), undefined);
});

test('a replaced Firefox stream cannot trigger direct fallback for another title', async () => {
  const { playback, calls } = fixture({ captureLease: 'old', captureStop: () => ({ released: false }) });
  await playback.select(first, { firefox: true });
  playback.capture.tag = 'mine';
  playback.capture.status = async () => ({ state: 'source-error', tag: 'other', firefoxFailedAt: 10 });
  await playback.checkCapture(playback.session, 'old');
  assert.equal(playback.mode, 'failed');
  assert.equal(calls.some(c => c[0] === 'resolve'), false);
  assert.equal(calls.at(-1)[1], 'old');
});

test('live source errors terminate capture without starting a prerecorded stream', async () => {
  const { playback, calls } = fixture({ captureLease: 'active' });
  playback.capture.tag = 'mine';
  playback.capture.status = async () => ({ state: 'source-error', tag: 'mine', firefoxFailedAt: 10 });
  await playback.select({ ...first, live: true });
  assert.ok(playback.healthTimer);
  await playback.checkCapture(playback.session, 'active');
  assert.equal(playback.mode, 'failed');
  assert.equal(calls.some(c => c[0] === 'resolve'), false);
});

test('Firefox seek is bound to its original capture even across a queued change', async () => {
  const { playback } = fixture({ captureLease: 'active' });
  await playback.select(first, { firefox: true });
  const controls = [];
  playback.capture.control = (...args) => controls.push(args);
  await playback.controlCapture('forward');
  const pending = playback.controlCapture('back');
  playback.captureLease = 'replacement';
  await pending;
  assert.deepEqual(controls, [['forward', 'active']]);
});

test('hidden Firefox recovery keeps the unlocked Web Audio output for separate audio', async t => {
  const { playback, calls } = fixture({
    captureLease: 'active',
    resolve: () => ({ streamUrl: '/video', audioUrl: '/audio', duration: 100 }),
  });
  await playback.select(first, { firefox: true });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: true } });
  await playback.recoverCapture(playback.session, 'active', 59);
  assert.equal(calls.at(-1)[2].browserAudio, false);
  assert.equal(calls.at(-1)[2].startAt, 59);
});

test('YouTube decoder bounds open ranges without modifying explicit requests or shared headers', async t => {
  const signal = new AbortController().signal;
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.signal, signal);
    seen.push(new Headers(options.headers).get('range'));
    return new Response(null, { status: 206 });
  });
  for (const range of ['bytes=0-', 'bytes=2097152-', 'bytes=2-9', 'bytes=-32', 'bytes=0-1,5-6']) {
    const headers = { Range: range };
    await fetchYouTubeMedia('/media/video', { headers, signal });
    assert.equal(headers.Range, range);
  }
  assert.deepEqual(seen, ['bytes=0-1048575', 'bytes=2097152-3145727', 'bytes=2-9', 'bytes=-32', 'bytes=0-1,5-6']);
});

test('Firefox resumes from consumed content before an unseen source jump', async () => {
  const { playback, player, calls } = fixture();
  await playback.select(first, { firefox: true, position: 50 });
  playback.session.samples = [{ capture: 8, source: 59 }, { capture: 16, source: 100 }];
  player.position = 12.5;
  assert.equal(viewerPosition(playback.session, 17), 101);
  await playback.toggleCapture();
  await playback.toggleCapture();
  assert.deepEqual(calls.filter(c => c[0] === 'capture:open').at(-1), ['capture:open', first.id, 63]);
  assert.deepEqual(playback.session.samples, []);
});

test('live broadcasts resume without replaying the capture timestamp', async () => {
  const { playback, player, calls } = fixture();
  await playback.select({ ...first, live: true });
  player.position = 90;
  const previous = playback.captureLease;
  await playback.toggleCapture();
  await playback.toggleCapture();
  assert.notEqual(playback.captureLease, previous);
  assert.equal(calls.filter(c => c[0] === 'capture:open').length, 2);
  assert.deepEqual(calls.filter(c => c[0] === 'capture:play').at(-1), ['capture:play', first.id, 0]);
});

test('Auto respects data saver, cooldown, and steps down a stalled capture once', async () => {
  assert.equal(autoQuality({ saveData: true }), '480p30');
  assert.equal(autoQuality({ downlink: 2 }), '480p30');
  assert.equal(autoQuality({}, 500, 300), '480p30');
  assert.equal(autoQuality({}, 500, 501), '720p30');
  const { playback, calls, player } = fixture();
  await playback.select(first, { firefox: true, quality: 'auto' });
  player.position = 7;
  playback.handlePlayerError(stalled());
  await playback.pending;
  assert.deepEqual(calls.filter(c => c[0] === 'capture:start').at(-1), ['capture:start', '480p30']);
  assert.equal(playback.session.position, 7);
  playback.handlePlayerError(stalled());
  await playback.pending;
  assert.equal(playback.mode, 'failed');
});

test('audio-only never silently starts video or Firefox', async () => {
  const { playback, calls } = fixture({ resolve: () => ({ streamUrl: '/aac', audioOnly: true }) });
  await playback.select(first, { firefox: true, quality: 'audio' });
  assert.equal(calls.at(-1)[2].audioOnly, true);
  assert.equal(calls.at(-2)[1], first.id + '?quality=audio');
  await playback.select({ ...first, live: true }, { quality: 'audio' });
  assert.equal(playback.mode, 'failed');
  assert.ok(!calls.some(call => call[0] === 'capture:open'));
});

test('startup diagnostics separate watch page, playback confirmation and playlist without media identifiers', async () => {
  const { playback, calls } = fixture();
  playback.capture.open = async () => ({ sourceKind: 'watch' });
  await playback.select(first, { firefox: true });
  const startup = calls.at(-1)[2].startup;
  assert.equal(startup.route, 'Firefox · signed-in page');
  for (const key of ['selectedAt', 'lookupMs', 'playMs', 'captureMs']) assert.ok(startup[key] >= 0);
  assert.ok(!JSON.stringify(startup).includes(first.id));
  assert.ok(!JSON.stringify(startup).includes(first.title));
});

test('Firefox end waits for buffered playback to reach the source end', async () => {
  const { playback } = fixture({ captureLease: 'active' });
  await playback.select(first, { firefox: true });
  playback.capture.tag = 'mine';
  playback.capture.status = async () => ({ state: 'ready', tag: 'mine', endedAtCapture: 20 });
  let elapsed = 17, finishes = 0;
  playback.player.playing = true;
  playback.player.consumedCaptureTime = () => elapsed;
  playback.player.finishCapture = () => finishes++;
  await playback.checkCapture(playback.session, 'active');
  assert.equal(finishes, 0);
  elapsed = 20;
  await playback.checkCapture(playback.session, 'active');
  assert.equal(finishes, 1);
  await playback.stop();
});
