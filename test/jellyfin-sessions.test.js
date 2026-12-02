import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openSessionStore } from '../jellyfin-sessions.mjs';

const stateFile = 'openplay-jellyfin-sessions.json';
const unix = process.platform !== 'win32';

test('Jellyfin sign-in survives restart and sign-out invalidates the saved cookie', { skip: !unix, timeout: 12000 }, async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'openplay-sessions-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const item = 'a'.repeat(32);
  const token = 'jellyfin-fixture-token';
  let profileStatus = 200;
  const jellyfin = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/Users/AuthenticateByName') {
      return res.end(JSON.stringify({ AccessToken: token, User: { Id: item, Name: 'Fixture' } }));
    }
    if (url.pathname === '/Users/Me' && req.headers.authorization?.includes(token)) {
      return res.writeHead(profileStatus).end(JSON.stringify({ Id: item, Name: 'Fixture' }));
    }
    if (url.pathname === '/Items/' + item + '/PlaybackInfo' && req.headers.authorization?.includes(token)) {
      return res.end(JSON.stringify({ MediaSources: [{ Id: 'direct', Container: 'mp4', SupportsDirectPlay: true }] }));
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(jellyfin, 'listening');
  t.after(() => { jellyfin.closeAllConnections(); jellyfin.close(); });
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  let child;
  async function start() {
    child = spawn(process.execPath, ['server.mjs', '--api-only'], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), COOKIE_SECURE: 'true',
        OPENPLAY_SESSION_DIRECTORY: state, JELLYFIN_URL: 'http://127.0.0.1:' + jellyfin.address().port },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const running = child;
    t.after(() => running.kill());
    await Promise.race([
      once(running.stdout, 'data'),
      once(running, 'exit').then(([code]) => { throw Error('App exited before listening: ' + code); }),
    ]);
  }
  async function stop() {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
  }
  const base = 'http://127.0.0.1:' + port;
  const request = (route, cookie, body) => fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });

  await start();
  const login = await request('/api/jellyfin/login', undefined, { username: 'fixture', password: 'fixture-password' });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; SameSite=Strict; Secure/);
  const cookie = setCookie.split(';')[0];
  const cookieValue = cookie.slice(cookie.indexOf('=') + 1);
  assert.ok(!setCookie.includes(token));
  const file = path.join(state, stateFile);
  const saved = await readFile(file, 'utf8');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!saved.includes(cookieValue) && !saved.includes('fixture-password'));
  const { streamUrl } = await (await request('/api/jellyfin/playback/' + item, cookie)).json();
  assert.ok(streamUrl);
  await stop();
  await start();
  assert.equal((await request('/api/jellyfin/me', cookie)).status, 200);
  assert.equal((await request(streamUrl, cookie)).status, 404);
  assert.equal((await request('/api/jellyfin/playback/' + item, cookie)).status, 200);
  assert.equal((await request('/api/jellyfin/logout', cookie, {})).status, 200);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).sessions, []);
  await stop();
  await start();
  assert.equal((await request('/api/jellyfin/me', cookie)).status, 401);

  const nextLogin = await request('/api/jellyfin/login', undefined, { username: 'fixture', password: 'fixture-password' });
  const revokedCookie = nextLogin.headers.get('set-cookie').split(';')[0];
  profileStatus = 503;
  assert.equal((await request('/api/jellyfin/me', revokedCookie)).status, 200, 'An outage preserves the sign-in');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).sessions.length, 1);
  profileStatus = 401;
  assert.equal((await request('/api/jellyfin/me', revokedCookie)).status, 401);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).sessions, []);
  await stop();
  await start();
  profileStatus = 200;
  assert.equal((await request('/api/jellyfin/me', revokedCookie)).status, 401, 'A revoked sign-in cannot return after restart');
  await stop();
});

test('Jellyfin session storage rejects shared paths and filters expired records', { skip: !unix }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openplay-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const upstream = 'http://127.0.0.1:8096';
  const file = path.join(state, stateFile);
  await mkdir(state, { mode: 0o700 });
  await chmod(state, 0o755);
  assert.throws(() => openSessionStore(state, upstream, 64), /accessible only/);
  await chmod(state, 0o700);
  const store = openSessionStore(state, upstream, 64);
  const source = path.join(root, 'source');
  await writeFile(source, '{}', { mode: 0o600 });
  await symlink(source, file);
  assert.throws(() => store.load(), { code: 'ELOOP' });
  await rm(file);
  const sessions = [
    { id: 'a'.repeat(64), deviceId: 'b'.repeat(24), token: 'token', userId: 'user', username: 'fixture', expires: 1 },
  ];
  await writeFile(file, JSON.stringify({ version: 1, upstream, sessions }), { mode: 0o600 });
  assert.equal(store.load().size, 0);
  assert.throws(() => openSessionStore(state, 'http://127.0.0.1:9999', 64).load(), /does not match/);
  await chmod(file, 0o644);
  assert.throws(() => store.load(), /permissions/);
});
