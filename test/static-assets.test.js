import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';

async function start(t, cwd, file, env) {
  const socket = http.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = String(socket.address().port);
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, [file], {
    cwd, env: { ...process.env, ...env(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  const ready = await Promise.race([once(child.stdout, 'data'), exited]);
  assert.ok(Buffer.isBuffer(ready[0]), `${file} exited before listening`);
  return port;
}

function request(port, url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers, timeout: 3000 }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      } catch (error) { reject(error); }
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end();
  });
}

function readFirstChunk(port, url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: url, headers, timeout: 3000 }, res => {
      res.on('error', reject);
      res.once('end', () => reject(new Error('Response ended without data')));
      res.once('data', chunk => {
        resolve({ status: res.statusCode, headers: res.headers, chunk });
        req.destroy();
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('First chunk timed out')));
  });
}

test('both gateways close an interrupted upstream stream and remain available', { timeout: 10000 }, async t => {
  const app = http.createServer((req, res) => {
    if (req.url === '/assets/interrupted.m4s') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 8192 });
      res.write('first part of the segment', () => res.destroy());
      return;
    }
    res.end('ready');
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const appPort = String(app.address().port);
  const publicHost = 'test.example.ts.net:10000';
  const tailnetHost = 'test.example.ts.net:8443';
  const user = 'test@example.invalid';
  const publicGateway = await start(t, undefined, 'tools/public_gateway.mjs', port => ({
    OPENPLAY_PUBLIC_HOST: publicHost, OPENPLAY_PUBLIC_GATEWAY_PORT: port, OPENPLAY_APP_PORT: appPort,
    OPENPLAY_LAN_HOST: '', OPENPLAY_PUBLIC_AUTH_MODE: 'upstream', OPENPLAY_PAIRING_DIRECTORY: '',
  }));
  const tailnetGateway = await start(t, undefined, 'tools/tailnet_gateway.mjs', port => ({
    OPENPLAY_TAILNET_HOST: tailnetHost, OPENPLAY_TAILNET_GATEWAY_PORT: port, OPENPLAY_APP_PORT: appPort,
    OPENPLAY_TAILNET_LOGIN_SHA256: createHash('sha256').update(user).digest('hex'),
  }));
  for (const [port, headers] of [[publicGateway, { host: publicHost }],
    [tailnetGateway, { host: tailnetHost, 'tailscale-user-login': user }]]) {
    await assert.rejects(request(port, '/assets/interrupted.m4s', headers), { code: 'ECONNRESET' });
    const healthy = await request(port, '/', headers);
    assert.equal(healthy.status, 200);
    assert.equal(healthy.body.toString(), 'ready');
  }
});

test('static asset encoding is negotiated end to end through both authenticated gateways', { timeout: 12000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openplay-static-'));
  // Remove the fixture after the origin and both gateways have exited.
  try {
    await t.test('serve fixture variants and preserve their wire representation', async t => {
      for (const file of ['server.mjs', 'youtube.mjs', 'youtube-hls.mjs', 'extractor-command.mjs', 'jellyfin-hls.mjs', 'jellyfin-playback.mjs', 'jellyfin-sessions.mjs']) {
        await copyFile(new URL(`../${file}`, import.meta.url), path.join(root, file));
      }
      const name = 'fixture-ABCDEFGH.js';
      const asset = `/assets/${name}`;
      const content = Buffer.from('// playback fixture\n'.repeat(100));
      const br = brotliCompressSync(content);
      const gzip = gzipSync(content);
      const assets = path.join(root, 'dist', 'assets');
      await mkdir(assets, { recursive: true });
      await writeFile(path.join(root, 'dist', 'index.html'), '<p>OpenPlay</p>');
      await writeFile(path.join(assets, name), content);
      await writeFile(path.join(assets, `${name}.br`), br);
      await writeFile(path.join(assets, `${name}.gz`), gzip);
      await writeFile(path.join(assets, 'older-ABCDEFGH.js'), content);

      const app = await start(t, root, 'server.mjs', port => ({ PORT: port, HOST: '127.0.0.1', OPENPLAY_LOCAL_CAPTURE: '0' }));
      const publicHost = 'test.example.ts.net:10000';
      const publicGateway = await start(t, undefined, 'tools/public_gateway.mjs', port => ({
        OPENPLAY_PUBLIC_HOST: publicHost, OPENPLAY_PUBLIC_GATEWAY_PORT: port, OPENPLAY_APP_PORT: app,
        OPENPLAY_PUBLIC_AUTH_MODE: 'upstream', OPENPLAY_PAIRING_DIRECTORY: '',
      }));
      const tailnetHost = 'test.example.ts.net:8443';
      const user = 'test@example.invalid';
      const tailnet = await start(t, undefined, 'tools/tailnet_gateway.mjs', port => ({
        OPENPLAY_TAILNET_HOST: tailnetHost, OPENPLAY_TAILNET_GATEWAY_PORT: port, OPENPLAY_APP_PORT: app,
        OPENPLAY_TAILNET_LOGIN_SHA256: createHash('sha256').update(user).digest('hex'),
      }));
      const endpoints = [[app, {}], [publicGateway, { host: publicHost }], [tailnet, { host: tailnetHost, 'tailscale-user-login': user }]];
      for (const [port, headers] of endpoints) {
        const capabilities = await request(port, '/api/capabilities', headers);
        assert.equal(JSON.parse(capabilities.body).playbackCheck, false);
      }
      for (const height of [480, 720]) {
        await writeFile(path.join(assets, `openplay-check-${height}.m3u8`), '#EXTM3U\n');
      }
      await writeFile(path.join(assets, 'openplay-check-720-000.m4s'), Buffer.from('fixture segment'));
      const marker = Buffer.from('large segment fixture');
      const largeSegment = path.join(assets, 'openplay-check-720-001.m4s');
      const largeSize = 8 * 1024 * 1024;
      await writeFile(largeSegment, marker);
      await truncate(largeSegment, largeSize);
      for (const [port, headers] of endpoints) {
        const capabilities = await request(port, '/api/capabilities', headers);
        assert.equal(JSON.parse(capabilities.body).playbackCheck, true);
        const playlist = await request(port, '/assets/openplay-check-720.m3u8', headers);
        assert.equal(playlist.headers['content-type'], 'application/vnd.apple.mpegurl');
        assert.equal(playlist.body.toString(), '#EXTM3U\n');
        const segment = await request(port, '/assets/openplay-check-720-000.m4s', headers);
        assert.equal(segment.headers['content-type'], 'video/mp4');
        assert.equal(segment.body.toString(), 'fixture segment');
        const interrupted = await readFirstChunk(port, '/assets/openplay-check-720-001.m4s', headers);
        assert.equal(interrupted.status, 200);
        assert.equal(interrupted.headers['content-length'], String(largeSize));
        assert.deepEqual(interrupted.chunk.subarray(0, marker.length), marker);
        const stillServing = await request(port, '/assets/openplay-check-720-000.m4s', headers);
        assert.deepEqual(stillServing.body, segment.body);
        const cases = [
          ['gzip, br', 'br', br],
          ['br;q=0.2, GZIP;q=0.8', 'gzip', gzip],
          ['br;q=0, gzip;q=0, *;q=0.8', undefined, content],
          ['br;q=0, *;q=0.8', 'gzip', gzip],
          ['gzip;q=0.5, identity;q=1', undefined, content],
          ['', undefined, content],
        ];
        for (const [accept, coding, bytes] of cases) {
          const supplied = { ...headers, 'accept-encoding': accept };
          const result = await request(port, asset, supplied);
          assert.equal(result.status, 200);
          assert.equal(result.headers['content-encoding'], coding);
          assert.equal(result.headers['content-length'], String(bytes.length));
          assert.equal(result.headers.vary, 'Accept-Encoding');
          assert.match(result.headers['content-type'], /^text\/javascript/);
          assert.match(result.headers['cache-control'], /private, .*immutable/);
          assert.deepEqual(result.body, bytes);
          const head = await request(port, asset, supplied, 'HEAD');
          assert.equal(head.status, 200);
          assert.equal(head.headers['content-encoding'], coding);
          assert.equal(head.headers['content-length'], String(bytes.length));
          assert.equal(head.body.length, 0);
        }
        const rejected = await request(port, asset, { ...headers, 'accept-encoding': '*;q=0' });
        assert.equal(rejected.status, 406);
        assert.equal(rejected.headers.vary, 'Accept-Encoding');
        const older = await request(port, '/assets/older-ABCDEFGH.js', { ...headers, 'accept-encoding': 'br, gzip' });
        assert.equal(older.headers['content-encoding'], undefined);
        assert.deepEqual(older.body, content);
        assert.equal((await request(port, `${asset}.br`, headers)).status, 404);
        assert.equal((await request(port, '/', { ...headers, 'accept-encoding': 'br' })).headers['content-encoding'], undefined);
      }
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
