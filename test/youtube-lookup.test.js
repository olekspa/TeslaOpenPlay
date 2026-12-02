import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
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
    print(${JSON.stringify(JSON.stringify(result))})
`);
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
  const { searchYouTube, getYouTubeStreams } = await import('../youtube.mjs');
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
});
