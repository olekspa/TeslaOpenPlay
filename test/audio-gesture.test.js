import test from 'node:test';
import assert from 'node:assert/strict';
import { CanvasPlayer } from '../src/player/canvas-player.js';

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
