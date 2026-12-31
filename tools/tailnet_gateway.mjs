/** Tailnet-only gateway. Trust identity headers only from a local Tailscale Serve proxy.
 * Never place this behind Funnel: public requests have no authenticated identity. */
import http from 'node:http';
import { pipeline } from 'node:stream';
import { createHash, timingSafeEqual } from 'node:crypto';

const host = process.env.OPENPLAY_TAILNET_HOST || '';
const allowedHash = process.env.OPENPLAY_TAILNET_LOGIN_SHA256 || '';
const listenPort = Number(process.env.OPENPLAY_TAILNET_GATEWAY_PORT || 18790);
const appPort = Number(process.env.OPENPLAY_APP_PORT || 18787);
if (!/^[a-z0-9.-]+\.ts\.net:8443$/.test(host) || !/^[0-9a-f]{64}$/.test(allowedHash) ||
    ![listenPort, appPort].every(n=>Number.isInteger(n) && n>0 && n<65536)) {
  throw new Error('A valid tailnet hostname, identity hash and loopback ports are required.');
}
const expected = Buffer.from(allowedHash, 'hex');
const jellyfinSession = /^\/api\/jellyfin\/(?:login|logout|release|progress|subtitles|quick-connect\/(?:start|poll))$/;
const jellyfinRead = /^\/api\/jellyfin\/(?:me|search|catalogue|(?:playback|poster)\/[\da-f-]{8,})$/i;
const jellyfinMedia = /^\/jf\/(?:Videos\/[\da-f-]{8,}\/stream|hls\/[\w-]{32}\/[\w-]{24}\.(?:m3u8|mp4|m4s|ts))$/i;
const allowed = path => path === '/' || /^\/assets\/[a-zA-Z0-9_.-]+$/.test(path) ||
  path === '/api/capabilities' || /^\/api\/youtube\/(?:search|library|sponsors\/[\w-]{11}|streams\/[\w-]{11}|media\/[\w-]+)$/.test(path) ||
  /^\/capture\/(?:status|control|start|stop|index\.m3u8|init\.mp4|seg\d{5}\.m4s)$/.test(path) ||
  jellyfinSession.test(path) || jellyfinRead.test(path) || jellyfinMedia.test(path);
function deny(res, code=403) { res.writeHead(code, {'cache-control':'no-store', 'content-type':'text/plain; charset=utf-8'}); res.end('Access denied.'); }
const server = http.createServer((req, res) => {
  const user = req.headers['tailscale-user-login'];
  const digest = typeof user === 'string' ? createHash('sha256').update(user.toLowerCase()).digest() : Buffer.alloc(32);
  if (req.headers.host !== host || typeof user !== 'string' || !timingSafeEqual(digest, expected)) return deny(res);
  let url;
  try { url = new URL(req.url, `https://${host}`); } catch { return deny(res,400); }
  if (!allowed(url.pathname) || !['GET','HEAD','POST'].includes(req.method)) return deny(res,404);
  const isControl = /^\/capture\/(?:control|start|stop)$/.test(url.pathname);
  const isJellyfin = jellyfinSession.test(url.pathname) || jellyfinRead.test(url.pathname) || jellyfinMedia.test(url.pathname);
  const isWrite = isControl || jellyfinSession.test(url.pathname);
  if (req.method === 'POST' && (!isWrite || req.headers.origin !== `https://${host}` || req.headers['content-type']?.split(';')[0] !== 'application/json')) return deny(res);
  if (req.method !== 'POST' && isWrite) return deny(res,404);
  const headers = { host:`127.0.0.1:${appPort}` };
  for (const key of ['accept','range','if-range','content-type']) if (req.headers[key]) headers[key]=req.headers[key];
  if (url.pathname.startsWith('/assets/') && req.headers['accept-encoding']) headers['accept-encoding'] = req.headers['accept-encoding'];
  if (isJellyfin && req.headers.cookie) headers.cookie = req.headers.cookie;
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
    const limit = isControl ? 512 : 32 * 1024;
    req.on('data',chunk=>{ size+=chunk.length; if(size>limit){upstream.destroy();req.destroy();} });
  }
  req.pipe(upstream);
});
server.listen(listenPort,'127.0.0.1',()=>console.log('Tailnet gateway listening on loopback'));
