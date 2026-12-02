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

test('quality recovery requires sustained late frames and resets after an on-time frame', () => {
  const progress = new PlaybackProgress(0, 0, 20000);
  assert.equal(progress.recordFrame(100, true), false);
  assert.equal(progress.recordFrame(4300, true), false, 'Sparse frames alone do not indicate a deficit');
  assert.equal(progress.recordFrame(4400, false), false);
  for (let at = 5000; at < 9000; at += 250) {
    assert.equal(progress.recordFrame(at, true), false);
  }
  assert.equal(progress.recordFrame(9000, true), true);
  assert.equal(progress.check(9200, 1, false), null);
  assert.equal(progress.recordFrame(9250, true), false, 'Background time cannot trigger recovery');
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
