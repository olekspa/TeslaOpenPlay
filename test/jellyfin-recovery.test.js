import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { DeliveryWindow } from '../src/player/jellyfin-quality.js';
import { reportProgress } from '../jellyfin-playback.mjs';

const id = '12345678-90ab-cdef-1234-567890abcdef';
const compact = id.replaceAll('-', '');
const source = (name, language, index = 1, height = 720, bitrate = 2_000_000) => ({
  Id: name, SupportsDirectPlay: true, Container: 'mp4', RunTimeTicks: 1200_000_000, Bitrate: bitrate,
  MediaStreams: [{ Type: 'Video', Index: 0, Width: height * 16 / 9, Height: height },
    { Type: 'Audio', Index: index, Language: language, Codec: 'aac', IsDefault: true },
    { Type: 'Subtitle', Index: 8, Language: 'rus', Codec: 'srt' }],
  SupportsTranscoding: true, TranscodingUrl: '/Videos/' + id + '/master.m3u8?MediaSourceId=' + name,
});

async function fixture(t) {
  const state = { sources: [], revalidated: [] };
  const upstream = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid');
    req.resume();
    const send = data => res.end(JSON.stringify(data));
    if (url.pathname === '/Users/AuthenticateByName') return send({ AccessToken: 'fixture', User: { Id: 'viewer', Name: 'Test' } });
    assert.match(req.headers.authorization, /fixture/);
    if (url.pathname.endsWith('/PlaybackInfo')) return send({ MediaSources: state.sources, PlaySessionId: 'a'.repeat(32) });
    if (url.pathname === '/Items') {
      if (url.searchParams.has('parentId')) {
        assert.equal(url.searchParams.get('sortBy'), 'IndexNumber,SortName');
        return send({ Items: [], TotalRecordCount: 0 });
      }
      const start = Number(url.searchParams.get('StartIndex'));
      return send({ Items: Array.from({ length: 30 }, (_, i) => ({
        Id: (start + i + 1).toString(16).padStart(32, '0'), Name: 'Series ' + (start + i), Type: 'Series',
      })), TotalRecordCount: 600 });
    }
    if (url.pathname.startsWith('/Items/')) {
      assert.equal(url.searchParams.get('userId'), 'viewer');
      const key = url.pathname.split('/').at(-1);
      state.revalidated.push(key);
      if (!state.refuse) return send({ Id: state.replacement ?? key, Type: state.type ?? 'Series' });
    }
    res.writeHead(404).end();
  });
  const socket = http.createServer();
  for (const service of [upstream, socket]) {
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
  }
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const child = spawn(process.execPath, ['server.mjs', '--api-only'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), OPENPLAY_SESSION_DIRECTORY: '',
      JELLYFIN_URL: 'http://127.0.0.1:' + upstream.address().port }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  const base = 'http://127.0.0.1:' + port + '/api/jellyfin/';
  const login = await fetch(base + 'login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'fixture', password: 'test' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  state.get = path => fetch(base + path, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
  state.open = async (query, status = 200) => {
    const res = await state.get('playback/' + id + '?' + new URLSearchParams(query));
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    assert.doesNotMatch(JSON.stringify(data), /provider-|MediaSourceId|TranscodingUrl|fixture/);
    return data;
  };
  return state;
}

test('language, version and stream identity survive reordering, renumbering and a missing file', async t => {
  const f = await fixture(t);
  const english = source('provider-en', 'eng');
  const russian = source('provider-ru', 'ru-RU', 4);
  russian.MediaStreams.push({ Type: 'Audio', Index: 1, Language: 'en' });
  f.sources = [english, russian];
  const preferred = await f.open({ language: 'rus' });
  assert.equal(preferred.sourceIndex, 1);
  assert.equal(preferred.audioIndex, 4);
  assert.equal(preferred.nextSource, 0);
  assert.match(preferred.version, /^[\w-]{24}$/);
  const retry = { source: 1, version: preferred.version, language: 'ru', audio: 4 };
  f.sources.reverse();
  russian.MediaStreams[1].Index = 6;
  russian.MediaStreams[3].Index = 4;
  const resumed = await f.open({ ...retry, quality: 480 });
  assert.equal(resumed.sourceIndex, 0);
  assert.equal(resumed.audioIndex, 6);
  assert.equal(resumed.version, preferred.version);
  const explicit = await f.open({ ...retry, language: 'eng', conversion: 'aac' });
  assert.equal(explicit.audioIndex, 4);
  assert.equal(explicit.version, preferred.version);
  const alternate = await f.open({ version: preferred.nextVersion, exclude: preferred.version, language: 'rus' });
  assert.equal(alternate.version, preferred.nextVersion);
  assert.equal(alternate.nextSource, null);
  f.sources = [english, source('provider-new', 'rus', 7)];
  assert.equal((await f.open(retry)).audioIndex, 7);
  f.sources = [english, source('provider-de', 'deu')];
  assert.equal((await f.open(retry)).sourceIndex, 0);
  await f.open({ version: 'bad' }, 400);
  await f.open({ lighter: 1 }, 400);
});

test('Auto changes to a lighter input only with compatible audio and duration', async t => {
  const f = await fixture(t);
  const original = source('provider-4k', 'rus', 1, 2160, 88_700_000);
  const light = source('provider-hd', 'ru', 5, 1080, 5_000_000);
  const short = { ...light, Id: 'provider-trailer', RunTimeTicks: 200_000_000 };
  const incompatible = source('provider-en', 'eng');
  f.sources = [original, short, incompatible, light];
  const first = await f.open({ language: 'rus', quality: 480 });
  assert.equal(first.serverTranscoding, true);
  assert.equal(first.hasLighter, true);
  f.sources.reverse();
  const query = { language: 'rus', lighter: 1, version: first.version, quality: 480 };
  const next = await f.open(query);
  assert.equal(next.sourceHeight, 1080);
  assert.equal(next.audioIndex, 5);
  assert.equal(next.hasLighter, false);
  f.sources = [original, incompatible, short];
  assert.equal((await f.open({ language: 'rus' })).hasLighter, false);
  await f.open(query, 409);
});

test('older cards revalidate through the authenticated library after 18 pages', async t => {
  const f = await fixture(t);
  const original = '1'.padStart(32, '0');
  const browse = () => f.get('catalogue?parent=' + original);
  for (let start = 0; start < 540; start += 30) {
    const data = await (await f.get('search?q=series&start=' + start)).json();
    assert.equal(data.items.length, 30);
  }
  f.type = 'Movie';
  assert.equal((await browse()).status, 404);
  f.type = 'Series';
  f.replacement = '2'.padStart(32, '0');
  assert.equal((await browse()).status, 404);
  f.replacement = undefined;
  f.refuse = true;
  assert.equal((await browse()).status, 404);
  f.refuse = false;
  assert.equal((await browse()).status, 200);
  assert.equal((await browse()).status, 200);
  assert.deepEqual(f.revalidated, Array(4).fill(original));
});

test('a delayed stop cannot overtake a new grant across UUID spellings, methods or sign-ins', async t => {
  for (const reverse of [false, true]) {
    const seen = [], arrived = Promise.withResolvers(), resume = Promise.withResolvers();
    const upstream = http.createServer(async (req, res) => {
      let data = '';
      for await (const part of req) data += part;
      const body = JSON.parse(data);
      if (req.url.endsWith('/Stopped')) { arrived.resolve(); await resume.promise; }
      seen.push([body.ItemId, body.PositionTicks / 1e7]);
      res.writeHead(204).end();
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    t.after(() => { resume.resolve(); upstream.closeAllConnections(); upstream.close(); });
    const base = 'http://127.0.0.1:' + upstream.address().port;
    const [first, second] = reverse ? [compact, id.toUpperCase()] : [id.toUpperCase(), compact];
    const write = (who, grant, pos, stop) => reportProgress(base, 'fixture', { userId: who }, grant, pos, stop);
    const old = { itemId: first, resources: reverse, reported: true };
    const stopping = write('one', old, 20, true);
    await arrived.promise;
    const opening = write('one', { itemId: second, resources: !reverse }, 42);
    await write('two', { itemId: second }, 10);
    assert.deepEqual(seen, [[second, 10]]);
    resume.resolve();
    await Promise.all([stopping, opening]);
    assert.deepEqual(seen, [[second, 10], [first, 20], [second, 42]]);
  }
});

test('Auto separates slow preparation from slow transfers and ignores hidden-tab timer delays', () => {
  const w = new DeliveryWindow();
  const action = (reduce, switchFile, hidden = false) => w.action(500, hidden, 90, reduce, switchFile);
  w.record(4000, 5200, 130);
  w.record(4000, 5200, 200);
  assert.equal(action(true, true), 'saver');
  assert.equal(action(false, true), undefined);
  w.record(4000, 5300, 5000);
  assert.equal(action(false, true), undefined);
  w.record(4000, 5300, 5000);
  assert.equal(action(true, true, true), undefined);
  assert.equal(action(false, true), 'lighter');
  assert.equal(action(true, true), 'lighter');
  assert.equal(action(false, false), 'limit');
  assert.equal(w.action(5000, false, 90, true, true), undefined);
  w.record(4000, 300, 25);
  assert.equal(action(true, true), undefined);
});
