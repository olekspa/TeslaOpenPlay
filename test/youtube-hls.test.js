import assert from 'node:assert/strict';
import test from 'node:test';
import { parseYouTubeVod, validStream, youtubeManifest } from '../youtube-hls.mjs';

const url = 'https://media.googlevideo.com/private?sig=private';
const vod = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:7', '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXTINF:6.3,private metadata', url, '#EXTINF:1.7,', url, '#EXT-X-ENDLIST', ''].join('\r\n');

test('YouTube VOD reconstructs a local audio group and segment timeline without leaking origin data', () => {
  const segments = parseYouTubeVod(vod);
  assert.deepEqual(segments, [{ url, duration: 6.3 }, { url, duration: 1.7 }]);
  const hls = { a: { segments }, v: { segments }, bandwidth: 1200000 };
  const master = youtubeManifest('fixture', hls);
  assert.match(master, /URI="fixture_a"/);
  assert.match(master, /BANDWIDTH=1200000,AUDIO="main"\nfixture_v\n/);
  for (const track of ['a', 'v']) {
    const playlist = youtubeManifest('fixture', hls, track);
    assert.match(playlist, /#EXT-X-TARGETDURATION:7/);
    assert.ok(playlist.endsWith('#EXTINF:6.3,\nfixture_' + track + '_0\n#EXTINF:1.7,\nfixture_' + track + '_1\n#EXT-X-ENDLIST\n'));
    assert.doesNotMatch(playlist + master, /googlevideo|private|https:/);
  }
});

test('YouTube VOD declines live, encrypted, incomplete and unsupported playlists and non-CDN URLs', () => {
  for (const path of ['http://media.googlevideo.com/a', 'https://media.googlevideo.com.invalid/a',
    'https://user@media.googlevideo.com/a', 'https://media.googlevideo.com:8443/a', '/private', 'file:///tmp/file']) {
    assert.equal(validStream(path), false);
    assert.throws(() => parseYouTubeVod(vod.replace(url, path)));
  }
  for (const input of [vod.replace('#EXT-X-ENDLIST', ''), vod.replace('VOD', 'EVENT'),
    vod.replace(url, ''), vod.replace('6.3', '0'), vod.replace('6.3', 'NaN'),
    ...['KEY:METHOD=AES-128,URI="secret"', 'MAP:URI="init"', 'BYTERANGE:999', 'DISCONTINUITY']
      .map(tag => vod.replace('#EXTINF:', '#EXT-X-' + tag + '\n#EXTINF:'))]) {
    assert.throws(() => parseYouTubeVod(input));
  }
});
