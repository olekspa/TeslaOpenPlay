import test from 'node:test';
import assert from 'node:assert/strict';
import { requireBrowserPlayback } from '../src/player/browser-support.js';

test('canvas playback requires a secure context and the decoder/audio APIs', () => {
  const supported = { isSecureContext: true, VideoDecoder: class {}, AudioDecoder: class {}, AudioContext: class {} };
  assert.doesNotThrow(() => requireBrowserPlayback(supported));
  assert.throws(() => requireBrowserPlayback({ ...supported, isSecureContext: false }), /secure HTTPS/);
  for (const api of ['VideoDecoder', 'AudioDecoder', 'AudioContext']) {
    assert.throws(() => requireBrowserPlayback({ ...supported, [api]: undefined }), /WebCodecs and Web Audio/);
  }
});
