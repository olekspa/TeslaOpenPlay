import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

test('abandoned Jellyfin grants stop only started encodings, and logout stops the active grant', { timeout: 12000 }, async t => {
  const item = 'a'.repeat(32);
  const startedStops = [];
  let issued = 0;
  const jellyfin = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = data => res.end(JSON.stringify(data));
    if (url.pathname === '/Users/AuthenticateByName') return json({ AccessToken: 'fixture-token', User: { Id: item, Name: 'Fixture' } });
    if (url.pathname === '/Items/' + item + '/PlaybackInfo') {
      const play = String(++issued).padStart(32, '0');
      return json({ PlaySessionId: play, MediaSources: [{ SupportsTranscoding: true, TranscodingUrl: '/videos/' + item + '/master.m3u8' }] });
    }
    if (url.pathname === '/videos/' + item + '/master.m3u8') return res.end('#EXTM3U\nmain.m3u8\n');
    if (url.pathname === '/Videos/ActiveEncodings' && req.method === 'DELETE') {
      startedStops.push(url.searchParams.get('playSessionId'));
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
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), OPENPLAY_HLS_IDLE_MS: '1200',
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
  const opened = await negotiate();
  const unopened = await negotiate();
  assert.match(await (await get(opened.streamUrl)).text(), /^#EXTM3U/);
  for (let i = 0; i < 50 && startedStops.length < 1; i++) await delay(100);
  assert.deepEqual(startedStops, [String(1).padStart(32, '0')]);
  assert.equal((await get(opened.streamUrl)).status, 404);
  assert.equal((await get(unopened.streamUrl)).status, 404);
  const resumed = await negotiate();
  assert.match(await (await get(resumed.streamUrl)).text(), /^#EXTM3U/);
  assert.equal((await post('/api/jellyfin/logout', {}, cookie)).status, 200);
  for (let i = 0; i < 20 && startedStops.length < 2; i++) await delay(50);
  assert.deepEqual(startedStops, [String(1).padStart(32, '0'), String(3).padStart(32, '0')]);
  assert.equal((await get(resumed.streamUrl)).status, 401);
});
