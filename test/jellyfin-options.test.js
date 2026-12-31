import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { parseCaptions, captionAt } from '../src/player/captions.js';
import { DeliveryWindow, initialSaver, segmentDurations } from '../src/player/jellyfin-quality.js';
import { playbackTracks } from '../jellyfin-playback.mjs';
import { bufferJellyfinSeek, fetchJellyfinMedia, wholeJellyfinFragment } from '../src/player/jellyfin-media.js';

const origin = 'https://player.example';
const segment = origin + '/jf/hls/' + 'a'.repeat(32) + '/' + 'b'.repeat(24) + '.mp4';

function fragment({ url = segment, status = 206, body = 'abcd', headers } = {}) {
  const response = new Response(body, { status, headers: {
    'Content-Type': 'video/mp4', 'Content-Length': '4', 'Content-Range': 'bytes 0-3/4',
    'Accept-Ranges': 'bytes', 'Server-Timing': 'jellyfin;dur=35', ...headers,
  } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

test('a complete small Jellyfin HLS fragment reaches the sequential reader as one cancellable stream', async () => {
  let cancelled;
  const body = new ReadableStream({ cancel(reason) { cancelled = reason; } });
  const original = fragment({ body });
  const result = wholeJellyfinFragment(original, origin);
  assert.equal(result.status, 200);
  assert.equal(result.body, body);
  assert.equal(body.locked, false);
  assert.equal(result.headers.get('content-range'), null);
  assert.equal(result.headers.get('accept-ranges'), null);
  assert.equal(result.headers.get('content-length'), '4');
  assert.equal(result.headers.get('server-timing'), 'jellyfin;dur=35');
  assert.equal(result.headers.get('content-type'), 'video/mp4');
  await result.body.cancel('seek');
  assert.equal(cancelled, 'seek');
  for (const ext of ['mp4', 'm4s', 'ts']) {
    const media = wholeJellyfinFragment(fragment({ url: segment.replace(/mp4$/, ext) }), origin);
    assert.equal(media.status, 200);
    assert.equal(await media.text(), 'abcd');
  }
});

test('partial reads, large or uncertain lengths, other routes and playlists retain range semantics', () => {
  for (const options of [
    { headers: { 'Content-Range': 'bytes 2-5/6' } },
    { headers: { 'Content-Range': 'bytes 0-3/8' } },
    { headers: { 'Content-Range': 'bytes 0-3/*' } },
    { headers: { 'Content-Range': 'bytes 0-8388608/8388609', 'Content-Length': '8388609' } },
    { headers: { 'Content-Length': '3' } },
    { headers: { 'Content-Encoding': 'gzip' } },
    { status: 200 }, { status: 416 }, { body: null },
    { url: segment.replace(origin, 'https://other.example') },
    { url: segment.replace('mp4', 'm3u8') },
    { url: origin + '/jf/Videos/12345678/stream' },
  ]) {
    const original = fragment(options);
    assert.equal(wholeJellyfinFragment(original, origin), original);
  }
});

test('a public Jellyfin seek queues ten seconds of AAC before the playback clock starts', async () => {
  let decoded = 0;
  async function* packets() {
    for (let i = 0; i < 500; ++i) {
      decoded++;
      yield { timestamp: i * 1024 / 48000, buffer: { duration: 1024 / 48000 } };
    }
  }
  const output = bufferJellyfinSeek(packets(), new AbortController().signal, 10);
  assert.equal((await output.next()).value.timestamp, 0);
  assert.equal(decoded, 469);
  assert.equal((await Array.fromAsync(output)).length, 499);
});

test('a Jellyfin seek waits past a short segment tail and preserves the packet sequence', async () => {
  const gate = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const packets = Array.from({ length: 6 }, (_, i) => ({ timestamp: i, buffer: { duration: i ? 1 : 0.05 } }));
  async function* read() {
    yield packets[0];
    waiting.resolve();
    await gate.promise;
    yield* packets.slice(1);
  }
  const controller = new AbortController();
  const output = bufferJellyfinSeek(read(), controller.signal);
  let started = false;
  const first = output.next().then(result => { started = true; return result.value; });
  await waiting.promise;
  assert.equal(started, false);
  gate.resolve();
  assert.deepEqual([await first, ...await Array.fromAsync(output)], packets);
  const tail = packets.slice(0, 2);
  assert.deepEqual(await Array.fromAsync(bufferJellyfinSeek(tail, controller.signal)), tail);
  controller.abort();
  assert.deepEqual(await Array.fromAsync(bufferJellyfinSeek(tail, controller.signal)), []);
});

test('captions handle overlap, end boundaries, reverse seeks, Unicode and literal markup', () => {
  const cues = parseCaptions('WEBVTT\r\n\r\nNOTE do not display\n00:01.000 --> 00:30.000\nignored\n\n' +
    'cue-01\n00:00:02.000 --> 00:00:07.000 align:center\n<i>Їжак</i> &amp; світ\n二\n\n' +
    '00:03.000 --> 00:05.000\n&lt;img&gt;<b>!</b>\n\n00:04.000 --> 00:03.000\nbad\n\n' +
    '01:01:00.125 --> 01:02:00.000\nسفر');
  assert.equal(captionAt(cues, 7), '');
  assert.equal(captionAt(cues, 3660.125), 'سفر');
  assert.equal(captionAt(cues, 3.5), 'Їжак & світ\n二\n<img>!');
  assert.equal(captionAt(cues, 5), 'Їжак & світ\n二');
  assert.equal(captionAt(cues, 1.99), '');
});

test('Auto uses connection hints only when selected and needs both slow segments and low audio', () => {
  assert.equal(initialSaver('inherit', '480p30', {}), true);
  assert.equal(initialSaver('inherit', 'audio', { saveData: true }), false);
  assert.equal(initialSaver('720p30', '480p30', { downlink: 1 }), false);
  assert.equal(initialSaver('auto', '720p30', { downlink: 2 }), true);
  assert.equal(initialSaver('auto', '720p30', { saveData: true }), true);
  assert.equal(initialSaver('auto', '720p30', {}), false);
  const entries = segmentDurations('#EXTM3U\n#EXTINF:2.0,\na.m4s\n#EXTINF:4.1,title\n/b.ts\n#EXTINF:5,\nhttps://other.invalid/c.ts',
    'https://example.test/s/main.m3u8');
  assert.deepEqual([...entries], [['https://example.test/s/a.m4s', 2000], ['https://example.test/b.ts', 4100]]);
  const w = new DeliveryWindow();
  w.record(2000, 2275);
  assert.equal(w.shouldReduce(0, false, 30), false);
  w.record(4100, 5200);
  assert.equal(w.shouldReduce(600, false, 30), true);
  assert.equal(w.shouldReduce(600, true, 30), false);
  assert.equal(w.shouldReduce(600, false, 3), false);
  assert.equal(w.shouldReduce(null, false, 30), false);
  assert.equal(w.shouldReduce(1900, false, 30), false);
  w.record(2000, 500);
  assert.equal(w.shouldReduce(300, false, 30), false);
});

const streams = [
  { Type: 'Video', Index: 0, Height: 720, Width: 1280 },
  { Type: 'Audio', Index: 1, Language: 'en', Channels: 2, Codec: 'aac', Path: 'private' },
  { Type: 'Subtitle', Index: 2, Language: 'eng', Codec: 'pgssub', IsTextSubtitleStream: false },
  { Type: 'Subtitle', Index: 3, Language: 'ukr', Codec: 'srt', Title: 'private', DeliveryUrl: 'private' },
  { Type: 'Audio', Index: 4, Language: 'uk', Codec: 'aac', DisplayTitle: 'private' },
  { Type: 'Audio', Index: 6, Language: 'fr', IsExternal: true },
];
test('direct playback maps the audio ordinal separately from the Jellyfin index', () => {
  const source = { DefaultAudioStreamIndex: 4, MediaStreams: streams };
  assert.equal(playbackTracks(source).audioOrdinal, 1);
  assert.equal(playbackTracks(source, 1, 'ukr').audioOrdinal, 0);
  assert.equal(playbackTracks(source, undefined, 'fra').audioOrdinal, undefined);
  assert.equal(playbackTracks(source, 9).audioIndex, undefined);
});

test('Jellyfin grants isolate tracks, text delivery and ordered watch reports', { timeout: 20_000 }, async t => {
  const id = 'a'.repeat(32), playSession = 'b'.repeat(32), sourceId = 'video-source';
  const posts = [], subtitlePaths = [], manifests = [], selections = [];
  const delaying = Promise.withResolvers(), resume = Promise.withResolvers();
  let subtitle = 'WEBVTT\n\n00:00.500 --> 00:01.500\nКиїв';
  let rejectProgress = false;
  const upstream = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    let text = '';
    for await (const chunk of req) text += chunk;
    const send = data => res.end(JSON.stringify(data));
    if (url.pathname === '/Users/AuthenticateByName') return send({ AccessToken: 'private', User: { Id: 'account', Name: 'User' } });
    assert.match(req.headers.authorization, /private/);
    if (url.pathname.endsWith('/PlaybackInfo')) {
      const body = JSON.parse(text);
      selections.push(body.AudioStreamIndex);
      return send({ PlaySessionId: playSession, MediaSources: [{
        Id: sourceId, RunTimeTicks: 1200_000_000, SupportsDirectPlay: true, Container: 'mp4', MediaStreams: streams,
        SupportsTranscoding: true, TranscodingUrl: '/Videos/' + id + '/master.m3u8?audioStreamIndex=1&api_key=private',
      }] });
    }
    if (url.pathname.endsWith('/master.m3u8')) {
      manifests.push(url);
      return res.end('#EXTM3U\n#EXTINF:4,\npart.m4s\n#EXTINF:4,\nsecond.m4s\n#EXT-X-ENDLIST\n');
    }
    if (url.pathname.endsWith('.m4s')) {
      const fragment = Buffer.from('000000246d6f6f660000001c74726166000000147466647401000000fffffffffffff800', 'hex');
      res.writeHead(206, { 'content-range': 'bytes 0-35/36', 'content-length': fragment.length });
      return res.end(fragment);
    }
    if (url.pathname === '/Videos/ActiveEncodings') return res.writeHead(204).end();
    if (url.pathname.includes('/Subtitles/')) {
      subtitlePaths.push(url.pathname);
      return res.end(subtitle);
    }
    if (url.pathname.startsWith('/Sessions/Playing')) {
      posts.push([url.pathname, JSON.parse(text)]);
      // Live providers can spend several seconds resolving a playback start.
      if (posts.length === 1) await new Promise(resolve => setTimeout(resolve, 3000));
      if (url.pathname.endsWith('/Progress')) {
        delaying.resolve();
        await resume.promise;
      }
      return res.writeHead(rejectProgress ? 503 : 204).end();
    }
    if (url.pathname === '/Items') {
      return send({ Items: [{ Id: id, Name: 'Film', Type: 'Movie', UserData: {
        PlaybackPositionTicks: 555_000_000, Key: 'private' }, RunTimeTicks: 1200_000_000 }] });
    }
    res.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { resume.resolve(); upstream.closeAllConnections(); upstream.close(); });
  const socket = http.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, ['server.mjs', '--api-only'], { env: { ...process.env,
    HOST: '127.0.0.1', PORT: String(port), OPENPLAY_SESSION_DIRECTORY: '',
    JELLYFIN_URL: 'http://127.0.0.1:' + upstream.address().port }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  const base = 'http://127.0.0.1:' + port;
  const post = (path, data, cookie = '') => fetch(base + '/api/jellyfin/' + path, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const login = async () => (await post('login', { username: 'test', password: 'fixture' })).headers.get('set-cookie').split(';')[0];
  const cookie = await login(), other = await login();
  const get = path => fetch(base + path, { headers: { cookie } });
  const open = options => get('/api/jellyfin/playback/' + id + '?' + options);
  const search = progress => get('/api/jellyfin/search?q=test' + progress).then(r => r.json());
  assert.equal((await search('')).items[0].resumeAt, undefined);
  assert.equal((await search('&progress=1')).items[0].resumeAt, 55.5);
  assert.doesNotMatch(JSON.stringify(await search('&progress=1')), /private/);
  assert.equal((await open('audio=-1')).status, 400);
  assert.equal((await open('audio=2')).status, 400);
  const direct = await (await open('language=ukr')).json();
  assert.doesNotMatch(JSON.stringify(direct), /private|video-source|DisplayTitle/);
  assert.equal(direct.audioIndex, 4);
  assert.equal(direct.audioOrdinal, 1);
  assert.equal(direct.bitmapCount, 1);
  assert.deepEqual(direct.subtitleTracks.map(t => t.index), [3]);
  const { grant } = direct;
  const subs = index => post('subtitles', { grant, index }, cookie);
  assert.equal((await post('subtitles', { grant, index: 3 }, other)).status, 404);
  assert.equal((await subs(2)).status, 400);
  assert.equal((await subs('3')).status, 400);
  assert.equal((await (await subs(3)).json()).vtt, subtitle);
  assert.deepEqual(subtitlePaths, ['/Videos/' + id + '/' + sourceId + '/Subtitles/3/Stream.vtt']);
  subtitle = '<html>not text</html>';
  assert.equal((await subs(3)).status, 502);
  subtitle = 'WEBVTT\n\n' + 'x'.repeat(2 * 1024 * 1024);
  assert.equal((await subs(3)).status, 502);
  await post('release', { grant }, cookie);
  assert.equal((await subs(3)).status, 404);
  assert.deepEqual(posts, []);

  const hls = await (await open('audio=4&conversion=aac')).json();
  assert.equal(selections.at(-1), 4);
  assert.equal(hls.audioOrdinal, undefined);
  const playlist = await get(hls.streamUrl);
  assert.ok(playlist.ok);
  const fragments = (await playlist.text()).split('\n').filter(row => row.startsWith('/jf/'));
  const first = await get(fragments[0]);
  assert.equal(first.status, 206);
  assert.match(first.headers.get('server-timing'), /^jellyfin;dur=\d+$/);
  assert.equal(first.headers.get('content-range'), 'bytes 0-35/36');
  assert.equal(Buffer.from(await first.arrayBuffer()).readBigInt64BE(28), 0n);
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: new URL(base), configurable: true });
  t.after(() => {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else delete globalThis.location;
  });
  const second = await fetchJellyfinMedia(base + fragments[1], { headers: { cookie, range: 'bytes=0-' } });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('content-range'), null);
  assert.match(second.headers.get('server-timing'), /^jellyfin;dur=\d+$/);
  assert.equal(Buffer.from(await second.arrayBuffer()).readBigInt64BE(28), -2048n);
  assert.equal(manifests[0].searchParams.get('AudioStreamIndex'), '4');
  assert.equal(manifests[0].searchParams.has('audioStreamIndex'), false);
  const report = { grant: hls.grant, userId: 'account', position: 5.5 };
  assert.equal((await post('progress', report)).status, 401);
  assert.equal((await post('progress', report, other)).status, 404);
  assert.equal((await post('progress', { ...report, userId: 'wrong' }, cookie)).status, 400);
  assert.equal((await post('progress', { ...report, position: 121 }, cookie)).status, 400);
  assert.equal((await (await post('progress', report, cookie)).json()).synced, true);
  const late = post('progress', { ...report, position: 17 }, cookie);
  await delaying.promise;
  const released = await post('release', { ...report, position: 19 }, cookie);
  assert.ok(released.ok);
  assert.equal(posts.length, 2);
  const fresh = await (await open('audio=1')).json();
  const restarted = post('progress', { ...report, grant: fresh.grant, position: 1 }, cookie);
  resume.resolve();
  await Promise.all([late, restarted]);
  assert.deepEqual(posts.map(([path, body]) => [path, body.PositionTicks]), [
    ['/Sessions/Playing', 55_000_000], ['/Sessions/Playing/Progress', 170_000_000],
    ['/Sessions/Playing/Stopped', 190_000_000], ['/Sessions/Playing', 10_000_000],
  ]);
  assert.equal(posts[0][1].PlayMethod, 'Transcode');
  assert.equal(posts[0][1].AudioStreamIndex, 4);
  assert.equal(posts[0][1].PlaySessionId, playSession);
  assert.equal(posts[0][1].MediaSourceId, sourceId);
  assert.equal(posts[0][1].ItemId, id);
  assert.equal((await post('progress', report, cookie)).status, 404);
  assert.ok((await post('release', report, cookie)).ok);
  assert.equal(posts.length, 4);
  rejectProgress = true;
  assert.equal((await (await post('progress', { ...report, grant: fresh.grant }, cookie)).json()).synced, false);
  assert.ok((await post('release', { ...report, grant: fresh.grant }, cookie)).ok);
})
