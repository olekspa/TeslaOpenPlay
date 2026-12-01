import test from 'node:test';
import assert from 'node:assert/strict';
import { pickVideoCandidates } from '../youtube.mjs';

const format = (id, height, fps = 30, extra = {}) => ({ id, height, fps, ext: 'mp4', vcodec: 'avc1.640020', acodec: 'none', ...extra });

test('720p and 480p at ordinary frame rates precede more expensive and sub-480p formats', () => {
  const candidates = [
    format('1080', 1080), format('360', 360), format('720/60', 720, 60),
    format('480', 480), format('720', 720), format('2160', 2160),
    format('VP9', 720, 30, { vcodec: 'vp9' }),
  ];
  assert.deepEqual(pickVideoCandidates(candidates).map(entry => entry.id), ['720', '480', '720/60', '1080', '360']);
});

test('bounded probing keeps a low-resolution fallback even with many HD formats', () => {
  const candidates = Array.from({ length: 12 }, (_, index) => format('HD-' + index, 720));
  candidates.push(format('fallback', 360));
  const ranked = pickVideoCandidates(candidates);
  assert.equal(ranked.length, 6);
  assert.equal(ranked[0].id, 'HD-0');
  assert.equal(ranked.at(-1).id, 'fallback');
});

test('bandwidth saver never offers a source above 480p', () => {
  const candidates = [format('1080', 1080), format('720', 720), format('360', 360), format('480', 480)];
  assert.deepEqual(pickVideoCandidates(candidates, 480).map(entry => entry.id), ['480', '360']);
  assert.deepEqual(pickVideoCandidates(candidates.slice(0, 2), 480), []);
});
