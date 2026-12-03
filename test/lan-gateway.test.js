import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { issuePairingPin, revokePairing } from '../tools/public_pairing.mjs';

test('the LAN gateway refuses wildcard binds and upstream-only login', () => {
  const env = {
    ...process.env, OPENPLAY_LAN_HOST: 'openplay.example.test:8444',
    OPENPLAY_LAN_TLS_CERT: 'unused', OPENPLAY_LAN_TLS_KEY: 'unused', OPENPLAY_PAIRING_DIRECTORY: 'unused',
  };
  for (const invalid of [
    { OPENPLAY_LAN_BIND: '0.0.0.0', OPENPLAY_PUBLIC_AUTH_MODE: '' },
    { OPENPLAY_LAN_BIND: '127.0.0.1', OPENPLAY_PUBLIC_AUTH_MODE: 'upstream' },
    { OPENPLAY_LAN_BIND: '127.0.0.1', OPENPLAY_PUBLIC_AUTH_MODE: '', OPENPLAY_PAIRING_DIRECTORY: '' },
  ]) {
    const result = spawnSync(process.execPath, ['tools/public_gateway.mjs'], { env: { ...env, ...invalid }, encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /LAN access requires a DNS name, private IPv4 bind address, TLS files, and browser pairing/);
  }
});

const hasOpenSSL = spawnSync('openssl', ['version'], { timeout: 3000 }).status === 0;
test('LAN HTTPS pairs once, isolates its cookie, and preserves same-origin app controls',
  { skip: !hasOpenSSL, timeout: 12000 }, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'openplay-lan-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cert = path.join(dir, 'fixture.crt');
    const key = path.join(dir, 'fixture.key');
    const dns = 'openplay.example.test';
    function generateCertificate(name, keyPath, certPath) {
      const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=' + name, '-addext', 'subjectAltName=DNS:' + name,
        '-keyout', keyPath, '-out', certPath], { timeout: 5000 });
      assert.equal(generated.status, 0, generated.stderr?.toString());
    }
    generateCertificate(dns, key, cert);
    const pin = issuePairingPin(path.join(dir, 'pairing'));
    assert.match(pin, /^\d{5}$/);
    const pinState = JSON.parse(await readFile(path.join(dir, 'pairing', 'pin.json'), 'utf8'));
    assert.equal(pinState.pin, undefined);
    assert.equal(pinState.attempts, 0);

    let forwarded;
    const app = http.createServer((req, res) => {
      forwarded = { url: req.url, origin: req.headers.origin, cookie: req.headers.cookie };
      req.resume();
      res.end('openplay fixture');
    }).listen(0, '127.0.0.1');
    await once(app, 'listening');
    t.after(() => { app.closeAllConnections(); app.close(); });
    const reserve = http.createServer().listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const { port } = reserve.address();
    await new Promise(resolve => reserve.close(resolve));
    const host = `${dns}:${port}`;
    const origin = `https://${host}`;
    const child = spawn(process.execPath, ['tools/public_gateway.mjs'], {
      env: { ...process.env, OPENPLAY_PUBLIC_AUTH_MODE: '', OPENPLAY_LAN_HOST: host, OPENPLAY_LAN_BIND: '127.0.0.1',
        OPENPLAY_LAN_TLS_CERT: cert, OPENPLAY_LAN_TLS_KEY: key, OPENPLAY_PAIRING_DIRECTORY: path.join(dir, 'pairing'),
        OPENPLAY_APP_PORT: String(app.address().port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    t.after(async () => { child.kill(); await exited; });
    await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('LAN gateway exited during startup'); })]);

    let certificateAuthority = await readFile(cert);
    function request(url, { method = 'GET', headers = {}, body, ca = certificateAuthority } = {}) {
      return new Promise((resolve, reject) => {
        const req = https.request({ hostname: '127.0.0.1', port, path: url, servername: dns, ca, method, agent: false,
          headers: { host, ...headers } }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        });
        req.once('error', reject);
        req.end(body);
      });
    }

    assert.equal((await request('/', { headers: { host: 'wrong.example.test' } })).status, 403);
    assert.equal((await request('/')).headers.location, '/pair');
    assert.equal((await request('/assets/example.js')).status, 401);
    const form = await request('/pair');
    const challenge = form.body.match(/name="challenge" value="([\w-]+)"/)[1];
    const formCookie = form.headers['set-cookie'][0].split(';')[0];
    assert.match(formCookie, /^__Host-openplay-lan-pair=/);
    const submit = (requestOrigin, pairingPin = pin) => request('/pair', { method: 'POST', headers: {
      origin: requestOrigin, cookie: formCookie, 'content-type': 'application/x-www-form-urlencoded',
    }, body: new URLSearchParams({ pin: pairingPin, challenge }).toString() });
    assert.equal((await submit('https://wrong.example.test')).status, 403);
    const paired = await submit(origin);
    assert.equal(paired.status, 303);
    assert.match(paired.headers['set-cookie'][0], /^__Host-openplay-lan=.*; Secure; HttpOnly/);
    const cookie = paired.headers['set-cookie'][0].split(';')[0];
    assert.equal((await submit(origin)).status, 410);
    assert.equal((await request('/')).status, 303);
    assert.equal((await request('/', { headers: { cookie: cookie.replace('-lan=', '=') } })).status, 303);
    assert.equal((await request('/', { headers: { cookie } })).body, 'openplay fixture');
    assert.equal(forwarded.cookie, undefined);

    if (process.platform !== 'win32') {
      const nextCert = path.join(dir, 'next.crt');
      const nextKey = path.join(dir, 'next.key');
      generateCertificate(dns, nextKey, nextCert);
      await copyFile(nextCert, cert);
      const rejected = once(child.stderr, 'data', { signal: AbortSignal.timeout(3000) });
      assert.equal(child.kill('SIGHUP'), true);
      assert.match(String((await rejected)[0]), /reload failed/);
      assert.equal((await request('/', { headers: { cookie } })).status, 200);

      await copyFile(nextKey, key);
      const reloaded = once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
      assert.equal(child.kill('SIGHUP'), true);
      assert.match(String((await reloaded)[0]), /certificate reloaded/);
      certificateAuthority = await readFile(nextCert);
      assert.equal((await request('/', { headers: { cookie } })).status, 200);

      generateCertificate('wrong.example.test', nextKey, nextCert);
      await copyFile(nextCert, cert);
      await copyFile(nextKey, key);
      const wrongName = once(child.stderr, 'data', { signal: AbortSignal.timeout(3000) });
      assert.equal(child.kill('SIGHUP'), true);
      assert.match(String((await wrongName)[0]), /reload failed/);
      assert.equal((await request('/', { headers: { cookie } })).status, 200);
    }
    const control = requestOrigin => request('/capture/stop', { method: 'POST', headers: {
      origin: requestOrigin, cookie, 'content-type': 'application/json',
    }, body: '{}' });
    assert.equal((await control('https://wrong.example.test')).status, 403);
    assert.equal((await control(origin)).status, 200);
    assert.equal(forwarded.origin, `http://127.0.0.1:${app.address().port}`);
    assert.equal(forwarded.cookie, undefined);

    if (process.platform !== 'win32') {
      const directory = path.join(dir, 'pairing');
      issuePairingPin(directory);
      assert.equal((await request('/', { headers: { cookie } })).status, 200);
      revokePairing(directory);
      await assert.rejects(readFile(path.join(directory, 'pin.json')), { code: 'ENOENT' });
      const reloaded = once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
      assert.equal(child.kill('SIGHUP'), true);
      assert.match(String((await reloaded)[0]), /pairing key reloaded/);
      assert.equal((await request('/', { headers: { cookie } })).headers.location, '/pair');
      const refreshed = await submit(origin, issuePairingPin(directory));
      assert.equal(refreshed.status, 303);
      const newCookie = refreshed.headers['set-cookie'][0].split(';')[0];
      assert.equal((await request('/', { headers: { cookie: newCookie } })).status, 200);
      assert.equal((await request('/', { headers: { cookie } })).headers.location, '/pair');
    }
  });
