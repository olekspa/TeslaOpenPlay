import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { Readable, Writable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('YouTube keeps the playback slot through probing and cancels abandoned work', { timeout: 25000 }, async t => {
  const result = {
    title: 'Fixture',
    formats: [{ protocol: 'https', url: 'https://media.googlevideo.com/fixture',
      ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a.40.2', height: 480 }],
  };
  const splitId = 'zyxwvutsrqp';
  const split = { title: 'Split fixture', formats: [
    { ...result.formats[0], url: 'https://media.googlevideo.com/video', height: 720, acodec: 'none' },
    { ...result.formats[0], url: 'https://media.googlevideo.com/audio', ext: 'm4a', vcodec: 'none', abr: 128 },
    { ...result.formats[0], url: 'https://media.googlevideo.com/backup', ext: 'm4a', vcodec: 'none', abr: 64 },
    ...result.formats,
  ] };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'openplay-lookup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = path.join(dir, 'calls');
  await writeFile(path.join(dir, 'yt_dlp.py'), `import sys
from pathlib import Path
with Path(__file__).with_name('calls').open('a') as log:
    print(sys.argv[-1], file=log)
if '--flat-playlist' in sys.argv:
    print(${JSON.stringify(JSON.stringify({ entries: [null, { id: 'abcdefghijk', title: 'Fixture' }] }))})
elif sys.argv[-1].endswith(${JSON.stringify(splitId)}):
    print(${JSON.stringify(JSON.stringify(split))})
else:
    print(Path(__file__).with_name('formats.json').read_text(encoding='utf-8'))
`);
  const setFormats = formats => writeFile(path.join(dir, 'formats.json'), JSON.stringify({ ...result, formats }));
  await setFormats(result.formats);
  Object.assign(process.env, {
    PYTHONPATH: dir, YTDLP_PYTHON: process.platform === 'win32' ? 'python' : 'python3',
    YOUTUBE_BROWSER_CONTAINER: '', YOUTUBE_FIREFOX_PROFILE: '',
  });

  const started = Promise.withResolvers();
  let holdProbe = true;
  let respond;
  const probes = t.mock.method(https, 'request', (url, { signal }, callback) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => {
      if (respond) {
        respond(new URL(url).pathname, signal, statusCode => {
          callback({ statusCode, headers: { 'content-range': 'bytes 0-0/5000' }, destroy() {} });
        }, reason => request.emit('error', reason));
      } else if (holdProbe) {
        signal.addEventListener('abort', () => request.emit('error', signal.reason), { once: true });
        started.resolve();
      } else {
        const response = { statusCode: 206, headers: { 'content-range': 'bytes 0-0/5000' }, destroy() {} };
        queueMicrotask(() => callback(response));
      }
    };
    return request;
  });
  const { searchYouTube, getYouTubeStreams, proxyYouTube } = await import('../youtube.mjs');
  const viewer = new AbortController();
  const first = getYouTubeStreams('abcdefghijk', viewer.signal);
  const abandoned = assert.rejects(first, { name: 'AbortError' });
  await Promise.race([
    started.promise,
    abandoned.then(() => { throw new Error('Lookup ended before probing'); }),
  ]);
  await assert.rejects(getYouTubeStreams('lmnopqrstuv'), { statusCode: 503 });
  const searching = searchYouTube('fixture');
  viewer.abort();
  const [results] = await Promise.all([searching, abandoned]);
  assert.deepEqual(results, [
    { id: 'abcdefghijk', title: 'Fixture', uploader: '', duration: 0, live: false },
  ]);
  assert.equal((await readFile(calls, 'utf8')).trim().split(/\r?\n/).length, 2);
  assert.equal(probes.mock.callCount(), 1);

  holdProbe = false;
  const next = await getYouTubeStreams('lmnopqrstuv', undefined, 480);
  assert.equal(next.height, 480);
  assert.match(next.streamUrl, /^\/api\/youtube\/media\/[\w-]{32}$/);
  assert.equal(probes.mock.callCount(), 2);

  await t.test('audio-only probes only AAC and does not require a video grant', async () => {
    const requested = [];
    respond = (name, _signal, send) => { requested.push(name); send(206); };
    const media = await getYouTubeStreams(splitId, undefined, undefined, true);
    assert.equal(media.audioOnly, true);
    assert.deepEqual(requested, ['/audio']);
  });

  await t.test('probes the preferred AAC and video in parallel, with ranked audio fallback', { timeout: 8000 }, async () => {
    const requested = [];
    let sendVideo;
    respond = (name, _signal, send) => {
      requested.push(name);
      if (name === '/video') sendVideo = send;
      if (name === '/audio') {
        send(403);
        sendVideo(206);
      }
      if (name === '/backup') send(206);
    };
    const media = await getYouTubeStreams(splitId);
    assert.equal(media.height, 720);
    assert.match(media.audioUrl, /^\/api\/youtube\/media\/[\w-]{32}$/);
    assert.deepEqual(requested, ['/video', '/audio', '/backup']);
  });

  await t.test('cancels speculative audio when a muxed fallback wins', { timeout: 8000 }, async () => {
    const requested = [];
    let cancelled = false;
    respond = (name, signal, send, fail) => {
      requested.push(name);
      if (name === '/audio') {
        signal.addEventListener('abort', () => {
          cancelled = true;
          fail(signal.reason);
        }, { once: true });
      } else {
        send(name === '/video' ? 403 : 206);
      }
    };
    const media = await getYouTubeStreams(splitId);
    assert.equal(media.height, 480);
    assert.equal(media.audioUrl, null);
    assert.equal(cancelled, true);
    assert.deepEqual(requested, ['/video', '/audio', '/fixture']);
  });

  await t.test('prefer a numbered original AAC track over a default mux or higher bitrate dub', async () => {
    const original = { ...split.formats[1], format_id: '140-2', language_preference: 10, abr: 96 };
    const dub = { ...split.formats[2], language_preference: 5, abr: 192 };
    const requested = [];
    respond = (name, _signal, send) => { requested.push(name); send(206); };
    await setFormats([result.formats[0], split.formats[0], dub, original]);
    const stream = await getYouTubeStreams('abcdefghijk');
    assert.ok(stream.audioUrl);
    assert.deepEqual(requested.sort(), ['/audio', '/video']);
    requested.length = 0;
    respond = (name, _signal, send) => { requested.push(name); send(name === '/audio' ? 403 : 206); };
    await assert.rejects(getYouTubeStreams('abcdefghijk'), /refused/);
    assert.deepEqual(requested.sort(), ['/audio', '/video']);
    requested.length = 0;
    await setFormats([result.formats[0], split.formats[0], dub, { ...original, ext: 'webm', acodec: 'opus' }]);
    await assert.rejects(getYouTubeStreams('abcdefghijk'), /refused/);
    assert.deepEqual(requested, []);
  });

  await t.test('Opus is opt-in for split playback, follows original AAC and never substitutes a dub', async () => {
    const requested = [];
    const original = { ...split.formats[1], format_id: '140-1', language_preference: 10 };
    const alternate = { ...original, format_id: '251-1', acodec: 'opus', ext: 'webm',
      url: 'https://media.googlevideo.com/original-opus', abr: 190 };
    const dub = { ...alternate, language_preference: -10, url: 'https://media.googlevideo.com/dub', abr: 200 };
    await setFormats([split.formats[0], dub, alternate, original]);
    respond = (name, _signal, send) => { requested.push(name); send(name === '/audio' ? 403 : 206); };
    await assert.rejects(getYouTubeStreams('abcdefghijk'), /refused/);
    assert.deepEqual(requested, ['/video', '/audio']);
    requested.length = 0;
    const stream = await getYouTubeStreams('abcdefghijk', undefined, undefined, false, false, { opus: true });
    assert.equal(stream.audioContainer, 'webm');
    assert.ok(stream.audioUrl && stream.streamUrl);
    assert.deepEqual(requested, ['/video', '/audio', '/original-opus']);
    requested.length = 0;
    await assert.rejects(getYouTubeStreams('abcdefghijk', undefined, undefined, true, false, { opus: true }), /audio-only/);
    assert.deepEqual(requested, ['/audio']);
  });

  await t.test('only safe per-format headers reach probes, revalidation and media reads', async sub => {
    const expected = { 'user-agent': 'Fixture browser', accept: '*/*' };
    const requestHeaders = { ...expected, 'Accept-Language': 'en\r\nInvalid: yes',
      Host: 'private.invalid', Authorization: 'private', Cookie: 'private', Range: 'bytes=11-' };
    await setFormats([{ ...result.formats[0], height: 720, http_headers: requestHeaders }]);
    respond = (_name, _signal, send) => send(206);
    const lookup = () => getYouTubeStreams('hdrfixture1', undefined, undefined, false, true);
    const first = await lookup();
    const warm = await lookup();
    assert.notEqual(first.streamUrl, warm.streamUrl);
    for (const call of probes.mock.calls.slice(-2)) {
      assert.deepEqual(call.arguments[1].headers, { ...expected, range: 'bytes=0-0' });
    }
    assert.ok(!JSON.stringify(warm).includes('Fixture browser'));
    const upstream = sub.mock.method(https, 'request', (_url, _options, callback) => ({
      setTimeout() {}, on() {},
      end() { callback(Object.assign(Readable.from(['abc']), { statusCode: 206, headers: {} })); },
    }));
    const response = new Writable({ write(_chunk, _enc, done) { done(); } });
    response.writeHead = status => assert.equal(status, 206);
    await proxyYouTube({ method: 'GET', headers: { range: 'bytes=13-15', cookie: 'local' } },
      response, warm.streamUrl.split('/').at(-1));
    assert.deepEqual(upstream.mock.calls[0].arguments[1].headers, { ...expected, range: 'bytes=13-15' });
  });

  await t.test('VOD survives rejected file probes, honors the cap, and keeps every CDN URL on the server', async sub => {
    const requested = [];
    const format = (path, extra) => ({ protocol: 'm3u8_native', ext: 'mp4',
      url: 'https://media.googlevideo.com/' + path, ...extra });
    await setFormats([result.formats[0],
      ...[720, 480].map(height => format('v' + height, { vcodec: 'avc1', acodec: 'none', height })),
      format('dub', { vcodec: 'none', format_note: 'dubbed, high' }),
      format('high', { vcodec: 'none', format_note: 'Default, high' }),
      format('low', { vcodec: 'none', format_note: 'Default, low' })]);
    sub.mock.method(https, 'request', (url, options, callback) => ({
      setTimeout() {}, on() {},
      end() {
        const path = new URL(url).pathname;
        requested.push(path);
        const segment = path.startsWith('/segment/');
        if (segment) assert.equal(options.headers.range, undefined);
        const data = segment ? 'sound' : '#EXTM3U\n#EXTINF:6,\nhttps://media.googlevideo.com/segment' + path + '\n#EXT-X-ENDLIST\n';
        callback(Object.assign(Readable.from([Buffer.from(data)]), { statusCode: path === '/fixture' ? 403 : 200, headers: {} }));
      },
    }));
    const media = await getYouTubeStreams('abcdefghijk', undefined, 480);
    assert.equal(media.height, 480);
    assert.equal(media.hls, true);
    assert.equal(media.audioUrl, null);
    assert.deepEqual(requested, ['/fixture', '/v480', '/high']);
    const key = media.streamUrl.split('/').at(-1);
    const read = async (suffix, method = 'GET') => {
      let body = '';
      const response = new Writable({ write(chunk, _enc, done) { body += chunk; done(); } });
      response.writeHead = status => { response.status = status; };
      await proxyYouTube({ method, headers: { range: 'bytes=0-1023' } }, response, key + suffix);
      assert.doesNotMatch(body, /googlevideo|https:/);
      return [response.status, body];
    };
    assert.ok((await read(''))[1].includes(key + '_v'));
    assert.ok((await read('_a'))[1].includes(key + '_a_0'));
    assert.deepEqual(await read('_v', 'HEAD'), [200, '']);
    assert.deepEqual(await read('_a_0'), [200, 'sound']);
    assert.equal(requested.at(-1), '/segment/high');
    for (const path of ['_a_1', '_v_-1', '_x_0', '_a_00', '_v_0?src=other']) {
      assert.deepEqual(await read(path), [404, '']);
    }
    requested.length = 0;
    await assert.rejects(getYouTubeStreams('abcdefghijk', undefined, 480, false, true), /refused/);
    assert.deepEqual(requested, ['/fixture'], 'Firefox byte relay must not get a VOD playlist');
    requested.length = 0;
    const before = await readFile(calls, 'utf8');
    const recovered = await getYouTubeStreams('abcdefghijk', undefined, 480, false, false, { recovery: true });
    assert.ok(recovered.hls);
    assert.notEqual(recovered.streamUrl, media.streamUrl);
    assert.deepEqual(requested, ['/v480', '/high']);
    assert.equal(await readFile(calls, 'utf8'), before, 'revalidate both playlists without another extraction');
    await getYouTubeStreams('abcdefghijk', undefined, 480, false, false, { recovery: true });
    assert.notEqual(await readFile(calls, 'utf8'), before, 'saved references are single use');
  });

  await t.test('after a refusal, probe two alternatives together but prefer the higher rank', async () => {
    await setFormats([720, 540, 480].map(height => ({ ...result.formats[0], height,
      url: 'https://media.googlevideo.com/v' + height })));
    const order = [];
    let preferred;
    respond = (name, _signal, send) => {
      order.push(name);
      if (name === '/v720') send(403);
      if (name === '/v540') preferred = send;
      if (name === '/v480') { send(206); preferred(206); }
    };
    assert.equal((await getYouTubeStreams('abcdefghijk')).height, 540);
    assert.deepEqual(order, ['/v720', '/v540', '/v480']);
  });

  await t.test('reuse checks both tracks, issues fresh handles and discards rejected or expired entries', async sub => {
    let now = Date.now();
    sub.mock.method(Date, 'now', () => now);
    const count = async () => (await readFile(calls, 'utf8')).trim().split(/\r?\n/).length;
    const lookup = () => getYouTubeStreams(splitId, undefined, undefined, false, true);
    const requested = [];
    respond = (name, _signal, send) => { requested.push(name); send(206); };
    const first = await lookup();
    const coldCount = await count();
    requested.length = 0;
    const warm = await lookup();
    assert.equal(await count(), coldCount);
    assert.deepEqual(requested.sort(), ['/audio', '/video']);
    assert.notEqual(warm.streamUrl, first.streamUrl);
    assert.notEqual(warm.audioUrl, first.audioUrl);
    requested.length = 0;
    const recovered = await getYouTubeStreams(splitId, undefined, undefined, false, false, { recovery: true });
    assert.equal(await count(), coldCount);
    assert.deepEqual(requested.sort(), ['/audio', '/video']);
    assert.notEqual(recovered.streamUrl, warm.streamUrl);
    assert.notEqual(recovered.audioUrl, warm.audioUrl);
    let denied = false;
    respond = (name, _signal, send) => {
      if (name === '/audio' && !denied) { denied = true; send(403); } else send(206);
    };
    assert.equal((await lookup()).height, 720);
    assert.equal(await count(), coldCount + 1);
    now += 301000;
    await lookup();
    assert.equal(await count(), coldCount + 2);
    await getYouTubeStreams(splitId, undefined, 480, false, true);
    assert.equal(await count(), coldCount + 3);
    await getYouTubeStreams(splitId);
    assert.equal(await count(), coldCount + 4);
  });

  await t.test('only two consecutive complete refusals cool down the same relay selection', async sub => {
    await setFormats(result.formats);
    let now = Date.now();
    sub.mock.method(Date, 'now', () => now);
    const lookup = (id = 'qwertyuiopa') => getYouTubeStreams(id, undefined, 480, false, true);
    respond = (_name, _signal, send) => send(403);
    await assert.rejects(lookup(), /refused/);
    await assert.rejects(lookup(), /refused/);
    const before = await readFile(calls, 'utf8');
    await assert.rejects(lookup(), { statusCode: 503, retryAfter: 45 });
    assert.equal(await readFile(calls, 'utf8'), before);
    respond = (_name, _signal, send) => send(206);
    assert.equal((await lookup('zzzzzzzzzzz')).height, 480);
    assert.equal((await getYouTubeStreams('qwertyuiopa', undefined, 480)).height, 480);
    now += 45001;
    assert.equal((await lookup()).height, 480);
  });

  await t.test('long playback extends a media grant only for successful GETs', async sub => {
    await setFormats(result.formats);
    let now = Date.now();
    sub.mock.method(Date, 'now', () => now);
    respond = (_name, _signal, send) => send(206);
    const { streamUrl } = await getYouTubeStreams('abcdefghijk');
    let upstreamStatus = 206;
    probes.mock.mockImplementation((_url, _options, callback) => ({
      setTimeout() {}, on() {},
      end() { callback(Object.assign(Readable.from(['abc']), { statusCode: upstreamStatus, headers: {} })); },
    }));
    const read = async (minutes, method = 'GET') => {
      now += minutes * 60_000;
      const response = new Writable({ write(_chunk, _enc, done) { done(); } });
      response.writeHead = status => { response.status = status; };
      await proxyYouTube({ method, headers: {} }, response, streamUrl.split('/').at(-1));
      return response.status;
    };
    assert.equal(await read(40), 206);
    assert.equal(await read(40), 206);
    assert.equal(await read(40, 'HEAD'), 206);
    upstreamStatus = 403;
    assert.equal(await read(2), 403);
    assert.equal(await read(4), 404);
  });
});
