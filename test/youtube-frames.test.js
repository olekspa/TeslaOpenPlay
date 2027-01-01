import assert from 'node:assert/strict';
import test from 'node:test';
import { YouTubeFrames } from '../src/player/youtube-frames.js';

test('video recovery abandons a pending read and uses the audio position plus the track origin', async () => {
  const reads = [];
  const releases = [];
  const frames = new YouTubeFrames({
    canvases(at) {
      const read = Promise.withResolvers();
      reads.push({ at, ...read });
      return {
        next: () => read.promise,
        async return() {
          releases.push(at);
          // Simulate a decoder that does not dispose until its read finishes.
          await read.promise;
        },
      };
    },
  }, 3.5, 52);
  const next = frames.next();
  frames.restart(107);
  assert.deepEqual(reads.map(r => r.at), [55.5, 110.5]);
  reads[1].resolve({ done: false, value: 'current' });
  assert.deepEqual(await next, { done: false, value: 'current' });
  reads[0].reject(new Error('retired decoder'));
  await frames.return();
  frames.restart(0);
  assert.equal(reads.length, 2);
  assert.deepEqual(releases, [55.5, 110.5]);
  assert.deepEqual(await frames.next(), { done: true });
});

test('hardware failure retries only video at the latest seek or next frame and never loops', async () => {
  for (const phase of ['opening', 'playing', 'returning']) {
    const calls = [];
    const failed = new DOMException('Hardware decoder failed', 'EncodingError');
    const sink = kind => ({
      canvases(at) {
        calls.push([kind, at]);
        let first = true;
        return {
          async next() {
            if (first && (kind === 'default' || phase === 'playing')) {
              first = false;
              return { value: { timestamp: at, duration: 0.25 }, done: false };
            }
            throw failed;
          },
          async return() {},
        };
      },
    });
    const frames = new YouTubeFrames(sink('hardware'), 2, 11, error => {
      assert.equal(error, failed);
      return sink('default');
    });
    if (phase === 'playing') await frames.next();
    if (phase === 'returning') frames.restart(62);
    const expected = phase === 'playing' ? 13.25 : phase === 'returning' ? 64 : 13;
    assert.equal((await frames.next()).value.timestamp, expected);
    assert.deepEqual(calls.at(-1), ['default', expected]);
    await assert.rejects(frames.next(), failed);
    assert.equal(calls.filter(([kind]) => kind === 'default').length, 1);
    await frames.return();
  }
});

test('a replacement read still surfaces a real error and can be closed once', async () => {
  let released = 0;
  const frames = new YouTubeFrames({
    canvases: at => ({
      async next() {
        if (at > 1) throw new Error('current read failed');
        return { done: false, value: 'initial' };
      },
      async return() { released++; },
    }),
  }, 0, 0);
  assert.equal((await frames.next()).value, 'initial');
  frames.restart(10);
  await assert.rejects(frames.next(), /current read failed/);
  await frames.return();
  await frames.return();
  assert.equal(released, 2);
});
