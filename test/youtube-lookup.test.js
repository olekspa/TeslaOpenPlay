import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('YouTube keeps the playback slot through probing and cancels abandoned work', { timeout: 8000 }, async t => {
  const result = {
    title: 'Fixture',
    formats: [{ protocol: 'https', url: 'https://media.googlevideo.com/fixture',
      ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a.40.2', height: 480 }],
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'openplay-lookup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = path.join(dir, 'calls');
  await writeFile(path.join(dir, 'yt_dlp.py'), `import sys
from pathlib import Path
with Path(__file__).with_name('calls').open('a') as log:
    print(sys.argv[-1], file=log)
if '--flat-playlist' in sys.argv:
    print(${JSON.stringify(JSON.stringify({ entries: [null, { id: 'abcdefghijk', title: 'Fixture' }] }))})
else:
    print(${JSON.stringify(JSON.stringify(result))})
`);
  Object.assign(process.env, {
    PYTHONPATH: dir, YTDLP_PYTHON: process.platform === 'win32' ? 'python' : 'python3',
    YOUTUBE_BROWSER_CONTAINER: '', YOUTUBE_FIREFOX_PROFILE: '',
  });

  const started = Promise.withResolvers();
  let holdProbe = true;
  const probes = t.mock.method(https, 'request', (_url, { signal }, callback) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => {
      if (holdProbe) {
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
  await started.promise;
  await assert.rejects(getYouTubeStreams('lmnopqrstuv'), { statusCode: 503 });
  assert.deepEqual(await searchYouTube('fixture'), [
    { id: 'abcdefghijk', title: 'Fixture', uploader: '', duration: 0, live: false },
  ]);
  assert.equal((await readFile(calls, 'utf8')).trim().split(/\r?\n/).length, 2);
  assert.equal(probes.mock.callCount(), 1);
  viewer.abort();
  await abandoned;

  holdProbe = false;
  const next = await getYouTubeStreams('lmnopqrstuv', undefined, 480);
  assert.equal(next.height, 480);
  assert.match(next.streamUrl, /^\/api\/youtube\/media\/[\w-]{32}$/);
  assert.equal(probes.mock.callCount(), 2);
});
