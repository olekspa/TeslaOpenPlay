import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

test('Jellyfin transfers stay open on progress and abandoned grants release resources', { timeout: 22000 }, async t => {
  const item = 'a'.repeat(32);
  const directItem = 'b'.repeat(32);
  const startedStops = [];
  const directIdleMs = 1800;
  const chunkIntervalMs = 100;
  const progressingBody = 'abcdefghijklmnopqrstuv';
  let issued = 0;
  let holdEncodingStops;
  const jellyfin = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = data => res.end(JSON.stringify(data));
    if (url.pathname === '/Users/AuthenticateByName') return json({ AccessToken: 'fixture-token', User: { Id: item, Name: 'Fixture' } });
    if (url.pathname === '/Items/' + item + '/PlaybackInfo') {
      const play = String(++issued).padStart(32, '0');
      return json({ PlaySessionId: play, MediaSources: [{ SupportsTranscoding: true, TranscodingUrl: '/videos/' + item + '/master.m3u8' }] });
    }
    if (url.pathname === '/Items/' + directItem + '/PlaybackInfo') {
      return json({ MediaSources: [{ Id: 'direct', Container: 'mp4', SupportsDirectPlay: true }] });
    }
    if (url.pathname === '/Videos/' + directItem + '/stream') {
      const range = req.headers.range;
      if (range === 'bytes=30-31') return;
      res.writeHead(206, { 'content-type': 'video/mp4' });
      if (range === 'bytes=0-9' || range === 'bytes=10-13') {
        res.write('a');
        let index = 0;
        const timer = setInterval(() => {
          if (range === 'bytes=0-9') res.write('x');
          else if (++index === progressingBody.length - 1) res.end(progressingBody[index]);
          else res.write(progressingBody[index]);
        }, chunkIntervalMs);
        res.on('close', () => clearInterval(timer));
        return;
      }
      if (range === 'bytes=20-21') {
        res.write('a');
        return;
      }
      return res.end('fixture');
    }
    if (url.pathname === '/videos/' + item + '/master.m3u8') return res.end('#EXTM3U\nmain.m3u8\n');
    if (url.pathname === '/Videos/ActiveEncodings' && req.method === 'DELETE') {
      startedStops.push(url.searchParams.get('playSessionId'));
      if (holdEncodingStops) {
        void holdEncodingStops.then(() => res.writeHead(204).end());
        return;
      }
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  jellyfin.listen(0, '127.0.0.1');
  await once(jellyfin, 'listening');
  t.after(() => { jellyfin.closeAllConnections(); jellyfin.close(); });
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['server.mjs', '--api-only'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), OPENPLAY_MEDIA_IDLE_MS: '1800', OPENPLAY_DIRECT_IDLE_MS: String(directIdleMs),
      JELLYFIN_URL: 'http://127.0.0.1:' + jellyfin.address().port },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  const base = 'http://127.0.0.1:' + port;
  const post = (path, data, cookie) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(data),
  });
  const login = await post('/api/jellyfin/login', { username: 'fixture', password: 'fixture' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const get = path => fetch(base + path, { headers: { cookie } });
  const negotiate = async () => (await get('/api/jellyfin/playback/' + item)).json();
  const negotiateDirect = async () => (await get('/api/jellyfin/playback/' + directItem)).json();
  const direct = await negotiateDirect();
  const unusedDirect = await negotiateDirect();
  assert.equal(direct.serverTranscoding, false);
  const openRead = await fetch(base + direct.streamUrl, { headers: { cookie, range: 'bytes=0-9' } });
  assert.equal(openRead.status, 206);
  t.after(() => openRead.body?.cancel().catch(() => {}));
  const opened = await negotiate();
  const unopened = await negotiate();
  assert.match(await (await get(opened.streamUrl)).text(), /^#EXTM3U/);
  for (let i = 0; i < 50 && startedStops.length < 1; i++) await delay(100);
  assert.deepEqual(startedStops, [String(1).padStart(32, '0')]);
  assert.equal((await get(opened.streamUrl)).status, 404);
  assert.equal((await get(unopened.streamUrl)).status, 404);
  assert.equal((await get(unusedDirect.streamUrl)).status, 404);
  assert.equal(await (await get(direct.streamUrl)).text(), 'fixture');
  await openRead.body.cancel();
  let expired;
  for (let i = 0; i < 50; i++) {
    const response = await fetch(base + direct.streamUrl, { method: 'HEAD', headers: { cookie } });
    if (response.status === 404) { expired = true; break; }
    assert.ok([206, 410].includes(response.status), 'A HEAD racing expiry can be canceled');
    await delay(100);
  }
  assert.equal(expired, true, 'Direct grant expires after the final read closes');
  const reopenedDirect = await negotiateDirect();
  assert.equal(await (await get(reopenedDirect.streamUrl)).text(), 'fixture');
  assert.equal(startedStops.length, 1, 'Direct grant needs no encoder stop');
  const directRange = range => fetch(base + reopenedDirect.streamUrl, { headers: { cookie, range } });
  const progressing = await directRange('bytes=10-13');
  assert.equal(progressing.status, 206);
  assert.equal(await progressing.text(), progressingBody, 'Steady response outlives its idle timeout');
  const stalled = await directRange('bytes=20-21');
  assert.equal(stalled.status, 206);
  await assert.rejects(stalled.text(), { name: 'TypeError' });
  assert.equal((await directRange('bytes=30-31')).status, 504);


  const resumed = await negotiate();
  assert.match(await (await get(resumed.streamUrl)).text(), /^#EXTM3U/);
  assert.equal((await post('/api/jellyfin/logout', {}, cookie)).status, 200);
  for (let i = 0; i < 20 && startedStops.length < 2; i++) await delay(50);
  assert.deepEqual(startedStops, [String(1).padStart(32, '0'), String(3).padStart(32, '0')]);
  assert.equal((await get(resumed.streamUrl)).status, 401);

  // Windows child.kill terminates the process without delivering a POSIX signal.
  if (process.platform !== 'win32') {
    const signedIn = await post('/api/jellyfin/login', { username: 'fixture', password: 'fixture' });
    const nextCookie = signedIn.headers.get('set-cookie').split(';')[0];
    const getAfterLogin = path => fetch(base + path, { headers: { cookie: nextCookie } });
    const acquire = async () => (await getAfterLogin('/api/jellyfin/playback/' + item)).json();
    const releasing = await acquire();
    const playing = await acquire();
    await acquire();
    for (const stream of [releasing, playing]) {
      assert.match(await (await getAfterLogin(stream.streamUrl)).text(), /^#EXTM3U/);
    }

    const held = Promise.withResolvers();
    holdEncodingStops = held.promise;
    const exited = once(child, 'exit');
    const releaseRequest = post('/api/jellyfin/release', { grant: releasing.grant }, nextCookie).catch(() => {});
    try {
      for (let i = 0; i < 40 && startedStops.length < 3; i++) await delay(25);
      assert.equal(startedStops[2], String(4).padStart(32, '0'));
      assert.equal(child.kill('SIGTERM'), true);
      for (let i = 0; i < 40 && startedStops.length < 4; i++) await delay(25);
      assert.deepEqual(startedStops.slice(2), ['4', '5'].map(id => id.padStart(32, '0')));
      const earlyExit = await Promise.race([exited.then(() => true), delay(100, false)]);
      assert.equal(earlyExit, false, 'Waits for both confirmation responses before exit');
    } finally {
      held.resolve();
    }
    assert.deepEqual(await exited, [0, null]);
    await releaseRequest;
  }
});
