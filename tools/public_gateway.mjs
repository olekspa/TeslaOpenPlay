/** Route guard for an authenticated proxy or an explicitly configured LAN TLS listener. */
import http from 'node:http';
import { pipeline } from 'node:stream';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';

const lanHost = process.env.OPENPLAY_LAN_HOST || '';
const host = lanHost || process.env.OPENPLAY_PUBLIC_HOST || '';
const bindAddress = lanHost ? process.env.OPENPLAY_LAN_BIND : '127.0.0.1';
const listenPort = lanHost ? Number(lanHost.split(':')[1] || 443) : Number(process.env.OPENPLAY_PUBLIC_GATEWAY_PORT || 18792);
const appPort = Number(process.env.OPENPLAY_APP_PORT || 18787);
const pairingDir = process.env.OPENPLAY_PAIRING_DIRECTORY;
const upstreamAuth = process.env.OPENPLAY_PUBLIC_AUTH_MODE === 'upstream';
function privateIPv4(address) {
  if (typeof address !== 'string' || !isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}
if (lanHost) {
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]+(?::[1-9]\d{0,4})?$/.test(lanHost) ||
      !privateIPv4(bindAddress) || !pairingDir || upstreamAuth ||
      !process.env.OPENPLAY_LAN_TLS_CERT || !process.env.OPENPLAY_LAN_TLS_KEY) {
    throw new Error('LAN access requires a DNS name, private IPv4 bind address, TLS files, and browser pairing.');
  }
  if (new URL(`https://${lanHost}`).host !== lanHost) throw new Error('Use the canonical LAN HTTPS host and port.');
} else if (!/^[a-z0-9.-]+\.ts\.net:10000$/.test(host)) {
  throw new Error('A valid public hostname is required.');
}
if (![listenPort, appPort].every(n => Number.isInteger(n) && n > 0 && n < 65536)) {
  throw new Error('Valid gateway and app ports are required.');
}
if (!pairingDir && !upstreamAuth) throw new Error('OpenPlay public authentication is not configured.');
const pairing = pairingDir
  ? (await import('./public_pairing.mjs')).createPairing(pairingDir, `https://${host}`, { lan: Boolean(lanHost) })
  : null;
const jellyfinSession = /^\/api\/jellyfin\/(?:login|logout|release|progress|subtitles|quick-connect\/(?:start|poll))$/;
const jellyfinRead = /^\/api\/jellyfin\/(?:me|search|catalogue|(?:playback|poster)\/[\da-f-]{8,})$/i;
const jellyfinMedia = /^\/jf\/(?:Videos\/[\da-f-]{8,}\/stream|hls\/[\w-]{32}\/[\w-]{24}\.(?:m3u8|mp4|m4s|ts))$/i;
const allowed = path => path === '/' || /^\/assets\/[a-zA-Z0-9_.-]+$/.test(path) ||
  path === '/api/capabilities' || /^\/api\/youtube\/(?:search|library|sponsors\/[\w-]{11}|streams\/[\w-]{11}|media\/[\w-]+)$/.test(path) ||
  /^\/capture\/(?:status|control|start|stop|index\.m3u8|init\.mp4|seg\d{5}\.m4s)$/.test(path) ||
  jellyfinSession.test(path) || jellyfinRead.test(path) || jellyfinMedia.test(path);
function deny(res, code=403) { res.writeHead(code, {'cache-control':'no-store', 'content-type':'text/plain; charset=utf-8'}); res.end('Access denied.'); }
function handle(req, res) {
  if (req.headers.host !== host || (lanHost && !privateIPv4(req.socket.remoteAddress))) return deny(res);
  let url;
  try { url = new URL(req.url, `https://${host}`); } catch { return deny(res,400); }
  if (pairing && url.pathname === '/pair') {
    if (req.method === 'POST') {
      void pairing.enter(req, res).catch(() => { if (!res.headersSent) deny(res, 502); else res.destroy(); });
      return;
    }
    if (req.method === 'GET') return pairing.page(res);
    return deny(res, 405);
  }
  if (pairing && !pairing.paired(req)) {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(303, { location: '/pair', 'cache-control': 'no-store' });
      return res.end();
    }
    return deny(res, 401);
  }
  if (!allowed(url.pathname) || !['GET','HEAD','POST'].includes(req.method)) return deny(res,404);
  const isControl = /^\/capture\/(?:control|start|stop)$/.test(url.pathname);
  const isJellyfin = jellyfinSession.test(url.pathname) || jellyfinRead.test(url.pathname) || jellyfinMedia.test(url.pathname);
  const isWrite = isControl || jellyfinSession.test(url.pathname);
  if (req.method === 'POST' && (!isWrite || req.headers.origin !== `https://${host}` || req.headers['content-type']?.split(';')[0] !== 'application/json')) return deny(res);
  if (req.method !== 'POST' && isWrite) return deny(res,404);
  const headers = { host:`127.0.0.1:${appPort}` };
  for (const key of ['accept','range','if-range','content-type']) if (req.headers[key]) headers[key]=req.headers[key];
  if (url.pathname.startsWith('/assets/') && req.headers['accept-encoding']) headers['accept-encoding'] = req.headers['accept-encoding'];
  if (isJellyfin) {
    const session = req.headers.cookie?.match(/(?:^|;\s*)(media_session=[A-Za-z0-9_-]{43})(?=;|$)/)?.[1];
    if (session) headers.cookie = session;
  }
  if (req.method === 'POST') headers.origin=`http://127.0.0.1:${appPort}`;
  const jellyfinPlayback = jellyfinMedia.test(url.pathname) || url.pathname.startsWith('/api/jellyfin/playback/');
  const upstream = http.request({host:'127.0.0.1',port:appPort,path:url.pathname+url.search,method:req.method,headers,timeout:jellyfinPlayback ? 80000 : 55000}, response => {
    if (res.destroyed) {
      response.on('error', () => {});
      response.resume();
      return;
    }
    const resultHeaders = { 'cache-control':'no-store', 'x-content-type-options':'nosniff' };
    if (jellyfinMedia.test(url.pathname) && /^jellyfin;dur=\d+$/.test(response.headers['server-timing'])) {
      resultHeaders['server-timing'] = response.headers['server-timing'];
    }
    for (const key of ['content-type','content-length','content-range','accept-ranges','etag','last-modified','content-security-policy','cache-control','retry-after','content-encoding','vary']) if(response.headers[key]) resultHeaders[key]=response.headers[key];
    if (jellyfinSession.test(url.pathname) && response.headers['set-cookie']) resultHeaders['set-cookie'] = response.headers['set-cookie'];
    res.writeHead(response.statusCode || 502, resultHeaders);
    pipeline(response, res, () => {});
  });
  upstream.on('timeout',()=>upstream.destroy());
  res.on('close', () => {
    // A fully submitted control request must finish even if the browser leaves.
    if (!res.writableFinished && (req.method !== 'POST' || !req.complete)) upstream.destroy();
  });
  req.on('error', () => upstream.destroy());
  upstream.on('error', () => {
    if (res.destroyed) return;
    if (!res.headersSent) deny(res, 502);
    else res.destroy();
  });
  if (req.method === 'POST') {
    let size=0;
    const limit = isControl ? 512 : 16 * 1024;
    req.on('data',chunk=>{ size+=chunk.length; if(size>limit){upstream.destroy();req.destroy();} });
  }
  req.pipe(upstream);
}
function lanCredentials() {
  const cert = readFileSync(process.env.OPENPLAY_LAN_TLS_CERT);
  const key = readFileSync(process.env.OPENPLAY_LAN_TLS_KEY);
  const leaf = new X509Certificate(cert);
  const now = Date.now();
  if (!leaf.checkHost(new URL(`https://${lanHost}`).hostname) ||
      now < Date.parse(leaf.validFrom) || now >= Date.parse(leaf.validTo)) {
    throw new Error('The LAN TLS certificate must cover the configured DNS name and be currently valid.');
  }
  return { cert, key, minVersion: 'TLSv1.2' };
}

const server = lanHost ? https.createServer(lanCredentials(), handle) : http.createServer(handle);
if (lanHost && process.platform !== 'win32') {
  process.on('SIGHUP', () => {
    try {
      server.setSecureContext(lanCredentials());
      console.log('LAN HTTPS certificate reloaded');
    } catch {
      console.error('LAN HTTPS certificate reload failed. Keeping the current certificate.');
    }
    try {
      if (pairing.reloadKey()) console.log('LAN browser pairing key reloaded');
    } catch {
      console.error('LAN browser pairing key reload failed. Keeping the current key.');
    }
  });
}
server.listen(listenPort, bindAddress, () => console.log(lanHost ? 'LAN HTTPS gateway listening' : 'Public route guard listening on loopback'));
