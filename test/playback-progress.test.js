import test from 'node:test';
import assert from 'node:assert/strict';
import { CanvasPlayer } from '../src/player/canvas-player.js';
import { PlaybackProgress } from '../src/player/playback-progress.js';

test('the watchdog detects pending media even while the playback clock advances', async () => {
  const progress = new PlaybackProgress(performance.now(), 0, 2000);
  const next = Promise.withResolvers();
  let closed = false;
  const reader = progress.read('video', 'first', {
    next: () => next.promise,
    return: async () => { closed = true; },
  });
  assert.deepEqual(await reader.next(), { value: 'first', done: false });
  const read = reader.next();
  const since = progress.pending.get('video');
  assert.ok(Number.isFinite(since));
  assert.equal(progress.check(since + 1000, 1, true), null);
  assert.equal(progress.check(since + 2001, 2, true), 'video');
  next.resolve({ done: true });
  assert.deepEqual(await read, { value: undefined, done: true });
  assert.equal(progress.pending.size, 0);
  assert.equal(closed, true);
});

test('the watchdog gives a fresh window after a hidden page or suspended timers', () => {
  const progress = new PlaybackProgress(0, 0, 2000);
  assert.equal(progress.check(1000, 0, true), null);
  assert.equal(progress.check(2000, 0, false), null);
  assert.equal(progress.check(3000, 0, true), null);
  assert.equal(progress.check(9000, 0, true), null);
  assert.equal(progress.check(10000, 0, true), null);
  assert.equal(progress.check(11000, 0, true), 'clock');
  assert.equal(progress.check(12000, 0.02, true), null);
});

test('quality recovery detects sustained late frames interleaved with on-time frames', () => {
  const progress = new PlaybackProgress(0, 0, 20000);
  for (let frame = 0; frame < 40; frame++) {
    assert.equal(progress.recordFrame(frame * 100, frame % 2 === 0), false);
  }
  assert.equal(progress.recordFrame(4000, false), true);
});

test('quality recovery ignores a brief drop burst, low sample counts and suspended playback', () => {
  const progress = new PlaybackProgress(0, 0, 20000);
  for (let frame = 0; frame < 60; frame++) {
    assert.equal(progress.recordFrame(frame * 100, frame < 18), false);
  }
  for (let at = 6000; at <= 14000; at += 1000) {
    assert.equal(progress.recordFrame(at, true), false, 'Sparse samples do not justify reducing quality');
  }

  const suspended = new PlaybackProgress(0, 0, 20000);
  for (let at = 0; at <= 3000; at += 100) {
    assert.equal(suspended.recordFrame(at, true), false);
  }
  assert.equal(suspended.recordFrame(3100, true, false), false);
  assert.equal(suspended.recordFrame(4100, true), false, 'Hidden playback clears earlier drops');
  assert.equal(suspended.check(9000, 1, true), null);
  assert.equal(suspended.recordFrame(9000, true), false, 'Suspended timers clear earlier drops');
});

test('paused seeks update the position without opening media, and seeking to the end completes it', async () => {
  const states = [];
  const positions = [];
  const player = new CanvasPlayer({ getContext: () => ({}) }, {
    onState: state => states.push(state), onTime: time => positions.push(time),
  });
  player.url = '/fixture.mp4';
  player.options = {};
  player.duration = 80;
  player.position = 12.75;
  const opened = [];
  player.play = (url, options) => opened.push(options.startAt);
  await player.pause();
  player.seek(40);
  player.seek(Number.NaN);
  assert.deepEqual(positions, [12.75, 40]);
  assert.deepEqual(opened, []);
  player.resume();
  assert.deepEqual(opened, [40]);
  player.seek(80);
  assert.deepEqual(states, ['paused', 'ended']);
  assert.equal(player.position, 80);
  player.resume();
  assert.deepEqual(opened, [40, 0]);
});
