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

test('a crowded format list still probes distinct 480p and sub-480p alternatives', () => {
  const hd = Array.from({ length: 9 }, (_, index) => format('HD-' + index, 720, 30, { url: `https://example.invalid/${index}` }));
  const duplicate = { ...hd[0], id: 'duplicate' };
  const ranked = pickVideoCandidates([...hd, duplicate, format('480', 480), format('360', 360)]);
  assert.equal(ranked.length, 6);
  assert.deepEqual(ranked.slice(-2).map(format => format.id), ['480', '360']);
  assert.ok(!ranked.includes(duplicate));
});

test('same-resolution formats prefer the mode bitrate budget and keep costly fallbacks', () => {
  const candidates = [
    format('expensive muxed', 480, 30, { acodec: 'mp4a.40.2', tbr: 3600 }),
    format('slightly over with audio', 480, 30, { tbr: 1940 }),
    format('fits with audio', 480, 30, { tbr: 1800 }),
    format('unknown', 480),
  ];
  assert.deepEqual(pickVideoCandidates(candidates, 480).map(format => format.id), [
    'fits with audio', 'unknown', 'slightly over with audio', 'expensive muxed',
  ]);
  assert.equal(pickVideoCandidates(candidates)[0].id, 'expensive muxed');
});
