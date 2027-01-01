import { audioLanguage, hasLighterSource, playbackSources, readSubtitles, reportProgress, validPosition } from './jellyfin-playback.mjs';
import { searchYouTube, getYouTubeStreams, getSponsors, proxyYouTube } from './youtube.mjs';
import { createJellyfinHls, jellyfinHlsRoute, jellyfinQuality, normalizeJellyfinFragment, rewriteJellyfinPlaylist } from './jellyfin-hls.mjs';
import { hashSessionId, openSessionStore } from './jellyfin-sessions.mjs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, 'dist');
const revision = /^[a-f0-9]{40}$/.test(process.env.OPENPLAY_REVISION || '')
  ? process.env.OPENPLAY_REVISION : undefined;
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 8787);
const jellyfinBase = (process.env.JELLYFIN_URL || 'http://127.0.0.1:8096').replace(/\/$/, '');
const cookieSecure = process.env.COOKIE_SECURE === 'true';
const localCapture = process.env.OPENPLAY_LOCAL_CAPTURE === '1';
const signedInYoutube = localCapture && process.env.OPENPLAY_YOUTUBE_LIBRARY === '1';
const libraryViews = new Set(['home', 'subscriptions', 'history', 'watch-later', 'liked', 'search']);
const capturePort = Number(process.env.OPENPLAY_CAPTURE_PORT || 8790);
if (localCapture && (host !== '127.0.0.1' || !Number.isInteger(capturePort) || capturePort < 1 || capturePort > 65535)) {
  throw new Error('Local capture requires an IPv4 loopback listener and valid adapter port.');
}
const maxSessions = 64;
const sessionStore = openSessionStore(process.env.OPENPLAY_SESSION_DIRECTORY, jellyfinBase, maxSessions);
const sessions = sessionStore?.load() ?? new Map();
let sessionsChanged = Boolean(sessionStore);
const quickConnect = new Map();
const quickConnectTTL = 5 * 60 * 1000;
const maxQuickConnect = 64;
let startingQuickConnect = 0;
const sessionIdleMs = 24 * 60 * 60 * 1000;
const mediaIdleMs = Math.min(30 * 60_000, Math.max(1000, Number(process.env.OPENPLAY_MEDIA_IDLE_MS ?? process.env.OPENPLAY_HLS_IDLE_MS) || 5 * 60_000));
const directMediaIdleMs = Math.min(300_000, Math.max(1000, Number(process.env.OPENPLAY_DIRECT_IDLE_MS) || 60_000));
const encodingStops = [];
const pendingEncodingStops = new Set();
let activeEncodingStops = 0;
let shuttingDown = false;
const maxBodyBytes = 32 * 1024;
// Multi-source providers can return hundreds of tracks in one PlaybackInfo
// response. Bound both the decoded size and concurrent lookups, separately
// from the media reads needed to keep an already playing title running.
const maxPlaybackInfoBytes = 12 * 1024 * 1024;
const maxPlaybackLookups = 2;
let playbackLookups = 0;
let lastYouTubeRead = -Infinity;
const cataloguePageSize = 12;
const jellyfinId = /^[a-f0-9]{32}$|^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const catalogueTypes = 'Movie,Series,Season,Episode,BoxSet,Folder,Video';
const documentPolicy = "default-src 'self'; img-src 'self' https://i.ytimg.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const mediaPolicy = "sandbox; default-src 'none'";
const jellyfinDeviceProfile = {
  Name: 'Tesla Canvas WebCodecs',
  MusicStreamingTranscodingBitrate: 192_000,
  DirectPlayProfiles: [{ Type: 'Video', Container: 'mp4,m4v', VideoCodec: 'h264', AudioCodec: 'aac' }],
  TranscodingProfiles: [{
    Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'mp4', VideoCodec: 'h264',
    AudioCodec: 'aac', MaxAudioChannels: '2', MinSegments: 2, SegmentLength: 4,
  }],
  SubtitleProfiles: [],
};

function fitsJellyfinQuality(source, quality, requireMetadata) {
  const video = source.MediaStreams?.find(stream => stream.Type === 'Video');
  return [[video?.Width, quality.width], [video?.Height, quality.height], [source.Bitrate, quality.bitrate]]
    .every(([value, limit]) => Number.isFinite(value) && value > 0 ? value <= limit : !requireMetadata);
}

function send(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function sessionId(req) {
  const id = req.headers.cookie?.match(/(?:^|;\s*)media_session=([A-Za-z0-9_-]{43})(?=;|$)/)?.[1];
  return id && hashSessionId(id);
}

function sameOriginRequest(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  return origin === undefined || origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`;
}

function authHeader(session) {
  return `MediaBrowser Client="Tesla Canvas Media", Device="Web", DeviceId="${session.deviceId}", Version="0.1.0"${session.token ? `, Token="${session.token}"` : ''}`;
}

async function requestJson(url, options = {}) {
  const { timeout = 20_000, signal, limit = 4 * 1024 * 1024, ...request } = options;
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetch(url, { ...request, redirect: 'error', signal: signal ? AbortSignal.any([deadline, signal]) : deadline });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(`Upstream returned HTTP ${response.status}`), { status: response.status });
  }
  return readJson(response.body || [], limit);
}

async function readJson(req, limit = maxBodyBytes) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new RangeError('JSON body exceeds its size limit'), { code: 'JSON_TOO_LARGE' });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function sessionFor(req) {
  const id = sessionId(req);
  const session = sessions.get(id);
  if (!session) return;
  if (session.expires <= Date.now()) {
    revokeSession(id);
    return;
  }
  sessions.delete(id);
  session.expires = Date.now() + sessionIdleMs;
  sessions.set(id, session);
  sessionsChanged = true;
  return session;
}

function saveSessions(next) {
  sessionStore?.save(next);
  sessionsChanged = false;
}

function signIn(req, res, auth, deviceId) {
  if (res.destroyed || shuttingDown) return;
  const id = randomBytes(32).toString('base64url');
  const key = hashSessionId(id);
  const replaced = sessionId(req);
  const session = { token: auth.AccessToken, deviceId, userId: auth.User.Id, username: auth.User.Name, media: new Map(), expires: Date.now() + sessionIdleMs };
  const next = new Map(sessions);
  next.delete(replaced);
  const evicted = next.size >= maxSessions ? next.keys().next().value : undefined;
  next.delete(evicted);
  next.set(key, session);
  try { saveSessions(next); }
  catch { return send(res, 503, { error: 'OpenPlay could not save the Jellyfin sign-in.' }); }
  revokeSession(replaced);
  revokeSession(evicted);
  sessions.set(key, session);
  sessionsChanged = false;
  return send(res, 200, { user: { id: auth.User.Id, name: auth.User.Name } }, { 'set-cookie': `media_session=${id}; Path=/; HttpOnly; SameSite=Strict${cookieSecure ? '; Secure' : ''}` });
}

function expireEntries(entries) {
  const now = Date.now();
  for (const [id, value] of entries) if (value.expires <= now) entries.delete(id);
}

function revokeSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  sessionsChanged = true;
  session.revoked = true;
  for (const key of session.media.keys()) void releaseMedia(session, key).catch(() => {});
}

function drainEncodingStops() {
  while (activeEncodingStops < 4 && encodingStops.length) {
    const { query, authorization, resolve, reject } = encodingStops.shift();
    activeEncodingStops++;
    stopEncoding(query, authorization).then(resolve, reject).finally(() => {
      activeEncodingStops--;
      drainEncodingStops();
    });
  }
}

async function stopEncoding(query, authorization) {
  const response = await fetch(`${jellyfinBase}/Videos/ActiveEncodings?${query}`, {
    method: 'DELETE', headers: { Authorization: authorization }, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('Jellyfin did not confirm encoding cleanup.');
}

async function releaseMedia(session, key) {
  const grant = session.media.get(key);
  if (!grant) return;
  if (grant.release) return grant.release;
  if (grant.lastPosition !== undefined && !grant.stopping) {
    void reportProgress(jellyfinBase, authHeader(session), session, grant, grant.lastPosition, true);
  }
  grant.controller.abort();
  if (!grant.started) {
    session.media.delete(key);
    return;
  }
  if (encodingStops.length >= 128) {
    grant.retryAt = Date.now() + 30_000;
    throw new Error('The encoding cleanup queue is full.');
  }
  const query = new URLSearchParams({ deviceId: session.deviceId, playSessionId: grant.playSessionId });
  const pending = new Promise((resolve, reject) => {
    encodingStops.push({ query, authorization: authHeader(session), resolve, reject });
    drainEncodingStops();
  });
  grant.release = pending.then(() => {
    session.media.delete(key);
  }, error => {
    grant.release = undefined;
    grant.retryAt = Date.now() + 30_000;
    throw error;
  });
  const release = grant.release;
  pendingEncodingStops.add(release);
  const remove = () => pendingEncodingStops.delete(release);
  void release.then(remove, remove);
  return release;
}

const sessionSweep = setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expires <= now) revokeSession(id);
    else for (const [key, grant] of session.media) {
      const expired = grant.controller.signal.aborted ? now >= (grant.retryAt ?? 0) :
        grant.activeReads === 0 && now - grant.idleSince >= mediaIdleMs;
      if (!grant.release && expired) {
        void releaseMedia(session, key).catch(() => {});
      }
    }
  }
  expireEntries(quickConnect);
}, Math.min(60_000, Math.max(1000, mediaIdleMs / 4))).unref();

function checkpointSessions() {
  if (!sessionsChanged) return;
  try { saveSessions(sessions); }
  catch { console.warn('OpenPlay could not checkpoint Jellyfin sign-ins.'); }
}

const sessionCheckpoint = sessionStore && setInterval(checkpointSessions, 5 * 60_000).unref();

function catalogueCards(session, items, includeResume = false) {
  session.catalogue ??= new Map();
  return (Array.isArray(items) ? items : []).filter(item => jellyfinId.test(item?.Id)).map(item => {
    const folder = item.IsFolder === true || ['CollectionFolder', 'Series', 'Season', 'BoxSet', 'Folder'].includes(item.Type);
    const imageTag = typeof item.ImageTags?.Primary === 'string' ? item.ImageTags.Primary : '';
    session.catalogue.delete(item.Id);
    while (session.catalogue.size >= 512) {
      session.catalogue.delete(session.catalogue.keys().next().value);
      session.catalogueEvicted = true;
    }
    session.catalogue.set(item.Id, { folder, imageTag, type: item.Type, library: item.CollectionType });
    const ticks = item.UserData?.PlaybackPositionTicks;
    const duration = item.RunTimeTicks;
    const resume = includeResume && !folder && Number.isSafeInteger(ticks) && ticks >= 10_000_000 &&
      Number.isSafeInteger(duration) && duration > ticks;
    return {
      id: item.Id, name: item.Name || 'Untitled', folder, image: Boolean(imageTag), type: item.Type,
      ...(item.CollectionType === 'boxsets' ? { collections: true } : {}),
      year: item.ProductionYear, episode: item.IndexNumber,
      ...(resume ? { resumeAt: ticks / 10_000_000, duration: duration / 10_000_000 } : {}),
      ...(item.Type === 'Episode' ? { series: item.SeriesName, season: item.ParentIndexNumber } : {}),
    };
  });
}

async function jellyfinCatalogue(req, res, url) {
  const session = sessionFor(req);
  if (!session) return send(res, 401, { error: 'Sign in to Jellyfin.' });
  const user = encodeURIComponent(session.userId);
  const progress = url.searchParams.get('progress') === '1';
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const options = { headers: { Authorization: authHeader(session) }, signal: controller.signal };
  const parent = url.searchParams.get('parent');
  const start = url.searchParams.get('start') ?? '0';
  if (parent === null) {
    // Old tabs still receive the complete home response. New clients request
    // libraries first and fetch each optional shelf independently.
    const shelf = url.searchParams.get('shelf') ?? undefined;
    if (shelf && !['libraries', 'latest', 'resume'].includes(shelf)) {
      return send(res, 400, { error: 'Invalid shelf.' });
    }
    const [views, latest, resume] = await Promise.all([
      shelf && shelf !== 'libraries' ? {} : requestJson(jellyfinBase + '/UserViews?userId=' + user, options),
      shelf && shelf !== 'latest' ? [] : requestJson(jellyfinBase + '/Items/Latest?' + new URLSearchParams({
        userId: session.userId, includeItemTypes: 'Movie,Episode,Video', limit: '8', groupItems: 'true',
        enableUserData: String(progress), enableImageTypes: 'Primary',
      }), { ...options, timeout: 4000 }).catch(() => []),
      shelf && shelf !== 'resume' ? null : requestJson(jellyfinBase + '/UserItems/Resume?' + new URLSearchParams({
        userId: session.userId, mediaTypes: 'Video', includeItemTypes: 'Movie,Episode,Video',
        limit: '6', enableUserData: 'true', enableImageTypes: 'Primary', enableTotalRecordCount: 'false',
      }), { ...options, timeout: 2500 }).catch(() => null),
    ]);
    if (session.revoked) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    const libraries = catalogueCards(session, (views.Items || []).filter(item =>
      [undefined, null, '', 'movies', 'tvshows', 'homevideos', 'boxsets', 'mixed'].includes(item.CollectionType)));
    const continuing = catalogueCards(session, resume?.Items, true).filter(card => card.resumeAt);
    return send(res, 200, { libraries, continuing, items: catalogueCards(session, latest, progress), shelf });
  }
  if (!jellyfinId.test(parent) || !/^\d{1,7}$/.test(start)) {
    return send(res, 400, { error: 'Invalid Jellyfin catalogue request.' });
  }
  let folder = session.catalogue?.get(parent);
  if (!folder && session.catalogueEvicted) {
    // Older cards remain visible in long searches. Re-establish membership
    // and type through Jellyfin under the current user's token.
    const item = await requestJson(jellyfinBase + '/Items/' + parent + '?' +
      new URLSearchParams({ userId: session.userId, enableUserData: 'false' }),
    { ...options, timeout: 6000 }).catch(error => {
      if (![403, 404].includes(error.status)) throw error;
    });
    if (session.revoked) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    if (jellyfinId.test(item?.Id) && item.Id.replaceAll('-', '').toLowerCase() === parent.replaceAll('-', '').toLowerCase()
        && ['CollectionFolder', 'Series', 'Season', 'BoxSet', 'Folder'].includes(item.Type)) {
      catalogueCards(session, [{ ...item, Id: parent }]);
      folder = session.catalogue.get(parent);
    }
  }
  if (!folder?.folder) return send(res, 404, { error: 'Open the Jellyfin library again to browse this folder.' });
  // Keep a folder in the bounded cache while its children are paged in.
  session.catalogue.delete(parent);
  session.catalogue.set(parent, folder);
  const query = new URLSearchParams({
    userId: session.userId, parentId: parent, startIndex: start, limit: String(folder.library === 'boxsets' ? 48 : cataloguePageSize),
    includeItemTypes: folder.library === 'tvshows' ? 'Series' : folder.library === 'boxsets' ? 'BoxSet' : catalogueTypes,
    sortBy: ['Series', 'Season'].includes(folder.type) ? 'IndexNumber,SortName' : 'SortName',
    sortOrder: 'Ascending', enableUserData: String(progress), enableImageTypes: 'Primary',
  });
  const data = await requestJson(jellyfinBase + '/Items?' + query, options);
  if (session.revoked) return send(res, 401, { error: 'Sign in to Jellyfin.' });
  const items = data.Items || [];
  const next = Number(start) + items.length;
  return send(res, 200, { items: catalogueCards(session, items, progress), next: items.length && next < (data.TotalRecordCount ?? 0) ? next : null });
}

async function jellyfinPoster(req, res, id) {
  const session = sessionFor(req);
  if (!session) return send(res, 401, { error: 'Sign in to Jellyfin.' });
  const tag = session.catalogue?.get(id)?.imageTag;
  if (!tag) return send(res, 404, { error: 'Jellyfin artwork is unavailable.' });
  const query = new URLSearchParams({ maxWidth: '320', maxHeight: '480', tag });
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
  const upstream = await fetch(jellyfinBase + '/Items/' + id + '/Images/Primary?' + query, {
    headers: { Authorization: authHeader(session) }, redirect: 'error', signal,
  });
  if (session.revoked) {
    await upstream.body?.cancel();
    return send(res, 401, { error: 'Sign in to Jellyfin.' });
  }
  const contentType = upstream.headers.get('content-type');
  if (!upstream.ok || !/^image\/(?:jpeg|png|webp|gif|avif)$/i.test(contentType || '') || !upstream.body) {
    await upstream.body?.cancel();
    return send(res, 404, { error: 'Jellyfin artwork is unavailable.' });
  }
  res.writeHead(200, { 'content-type': contentType, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
  await pipeline(Readable.fromWeb(upstream.body), res);
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'POST' && url.pathname.startsWith('/api/jellyfin/') && !sameOriginRequest(req)) {
    return send(res, 403, { error: 'Same-origin request required.' });
  }
  if (url.pathname === '/api/health') {
    // A buffered player may have no open TCP connection between segments.
    const playbackActive = playbackLookups > 0 || performance.now() - lastYouTubeRead < 30_000 ||
      Array.from(sessions.values()).some(session => session.media.size > 0);
    return send(res, 200, { ok: true, revision, renderer: 'mediabunny-canvas',
      youtubeBackend: 'yt-dlp', jellyfinConfigured: Boolean(jellyfinBase), playbackActive });
  }
  if (url.pathname === '/api/capabilities') {
    const playbackCheck = !apiOnly && (await Promise.all([480, 720].map(height => staticFile(path.join(dist, 'assets', `openplay-check-${height}.m3u8`))))).every(Boolean);
    return send(res, 200, { revision, secureContext: Boolean(req.socket.encrypted) || host === '127.0.0.1' || host === 'localhost', webCodecs: 'browser-detected', canvasRenderer: true, localCapture, signedInYoutube, playbackCheck, notes: ['WebCodecs decode mode depends on the browser and codec.', 'No <video> element is used by the custom renderer.'] });
  }
  if (url.pathname === '/api/jellyfin/quick-connect/start' && req.method === 'POST') {
    expireEntries(quickConnect);
    if (quickConnect.size + startingQuickConnect >= maxQuickConnect) {
      return send(res, 429, { error: 'Too many pending codes. Try again in a few minutes.' });
    }
    startingQuickConnect++;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    try {
      const deviceId = randomBytes(12).toString('hex');
      const headers = { 'Authorization': authHeader({ deviceId }) };
      const challenge = await requestJson(`${jellyfinBase}/QuickConnect/Initiate`, { method: 'POST', headers, signal: controller.signal });
      if (res.destroyed) return;
      if (!/^[a-z0-9]{6}$/i.test(challenge.Code || '') || !challenge.Secret) {
        return send(res, 502, { error: 'Jellyfin returned an invalid Quick Connect code.' });
      }
      const handle = randomBytes(24).toString('base64url');
      quickConnect.set(handle, { secret: challenge.Secret, deviceId, expires: Date.now() + quickConnectTTL, polling: false });
      return send(res, 200, { code: challenge.Code, handle, expiresIn: quickConnectTTL / 1000 });
    } finally {
      res.off('close', cancel);
      startingQuickConnect--;
    }
  }
  if (url.pathname === '/api/jellyfin/quick-connect/poll' && req.method === 'POST') {
    const { handle } = await readJson(req, 512);
    const pending = quickConnect.get(handle);
    if (!pending || pending.expires <= Date.now()) {
      quickConnect.delete(handle);
      return send(res, 410, { error: 'The code expired. Request a new Quick Connect code.' });
    }
    if (pending.polling) return send(res, 200, { state: 'pending' });
    pending.polling = true;
    const headers = { 'Authorization': authHeader(pending) };
    try {
      const state = await requestJson(`${jellyfinBase}/QuickConnect/Connect?secret=${encodeURIComponent(pending.secret)}`, { headers });
      if (state.Authenticated !== true) return send(res, 200, { state: 'pending' });
      const auth = await requestJson(`${jellyfinBase}/Users/AuthenticateWithQuickConnect`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ Secret: pending.secret }),
      });
      quickConnect.delete(handle);
      if (pending.expires <= Date.now()) return send(res, 410, { error: 'The code expired. Request a new Quick Connect code.' });
      return signIn(req, res, auth, pending.deviceId);
    } catch (error) {
      if ([401, 404].includes(error.status)) {
        quickConnect.delete(handle);
        return send(res, 410, { error: 'The code expired or Quick Connect is unavailable. Request a new code.' });
      }
      throw error;
    } finally {
      pending.polling = false;
    }
  }
  if (url.pathname === '/api/jellyfin/login' && req.method === 'POST') {
    const { username, password } = await readJson(req);
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return send(res, 400, { error: 'Enter a Jellyfin username and password.' });
    const deviceId = randomBytes(12).toString('hex');
    let auth;
    try {
      auth = await requestJson(`${jellyfinBase}/Users/AuthenticateByName`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Authorization': `MediaBrowser Client="Tesla Canvas Media", Device="Web", DeviceId="${deviceId}", Version="0.1.0"` },
        body: JSON.stringify({ Username: username, Pw: password }),
      });
    } catch (error) {
      if ([401, 403].includes(error.status)) return send(res, 401, { error: 'Jellyfin did not accept these credentials.' });
      throw error;
    }
    return signIn(req, res, auth, deviceId);
  }
  if (url.pathname === '/api/jellyfin/logout' && req.method === 'POST') {
    const id = sessionId(req);
    if (sessions.has(id)) {
      const next = new Map(sessions);
      next.delete(id);
      try { saveSessions(next); }
      catch { return send(res, 503, { error: 'OpenPlay could not save the Jellyfin sign-out.' }); }
      revokeSession(id);
      sessionsChanged = false;
    }
    return send(res, 200, { ok: true }, { 'set-cookie': `media_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${cookieSecure ? '; Secure' : ''}` });
  }
  if (req.method === 'POST' && /^\/api\/jellyfin\/(release|progress|subtitles)$/.test(url.pathname)) {
    const action = url.pathname.split('/').at(-1);
    const session = sessionFor(req);
    if (!session) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    let body;
    try { body = await readJson(req, 256); } catch { return send(res, 400, { error: 'Invalid playback grant.' }); }
    if (typeof body?.grant !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(body.grant)) {
      return send(res, 400, { error: 'Invalid playback grant.' });
    }
    const grant = session.media.get(body.grant);
    const active = grant && !grant.controller.signal.aborted && !session.revoked;
    if (!active && action !== 'release') return send(res, 404, { error: 'Playback is no longer active.' });
    if (action === 'subtitles') {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      try {
        const vtt = await readSubtitles(jellyfinBase, authHeader(session), grant, body.index, controller.signal);
        if (vtt === null) return send(res, 400, { error: 'Choose a text subtitle track for this video.' });
        return send(res, 200, { vtt });
      } catch {
        return send(res, 502, { error: 'Jellyfin could not deliver this subtitle track.' });
      }
    }
    const canSync = active && body.userId === session.userId && validPosition(grant, body.position);
    if (action === 'progress') {
      if (!canSync) return send(res, 400, { error: 'Invalid playback position or account.' });
      const synced = await reportProgress(jellyfinBase, authHeader(session), session, grant, body.position);
      return send(res, 200, { synced });
    }
    // Never hold an encoder open waiting for watch history.
    const reporting = canSync && reportProgress(jellyfinBase, authHeader(session), session, grant, body.position, true);
    try { await releaseMedia(session, body.grant); }
    catch { return send(res, 502, { error: 'Playback stopped locally. Jellyfin encoding cleanup could not be confirmed.' }); }
    const synced = reporting ? await Promise.race([reporting, new Promise(resolve => setTimeout(resolve, 350))]) : undefined;
    return send(res, 200, { ok: true, synced });
  }
  if (url.pathname === '/api/jellyfin/me') {
    const session = sessionFor(req);
    if (!session) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      await requestJson(jellyfinBase + '/Users/Me', {
        headers: { Authorization: authHeader(session) }, timeout: 4000, signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      // Only an explicit rejection of the token invalidates a saved sign-in.
      if (error.status === 401 && !session.revoked) {
        revokeSession(sessionId(req));
        checkpointSessions();
      }
    }
    if (session.revoked) return send(res, 401, { error: 'Sign in to Jellyfin again.' });
    return send(res, 200, { user: { id: session.userId, name: session.username } });
  }
  if (req.method === 'GET' && url.pathname === '/api/jellyfin/catalogue' && url.searchParams.has('nextEpisode')) {
    const session = sessionFor(req);
    if (!session) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    const id = url.searchParams.get('nextEpisode');
    if (!jellyfinId.test(id)) return send(res, 400, { error: 'Invalid episode.' });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const options = { headers: { Authorization: authHeader(session) }, signal: controller.signal, timeout: 6000 };
    const current = await requestJson(jellyfinBase + '/Items/' + id + '?' +
      new URLSearchParams({ userId: session.userId }), options);
    const same = (a, b) => jellyfinId.test(a) && jellyfinId.test(b) &&
      a.replaceAll('-', '').toLowerCase() === b.replaceAll('-', '').toLowerCase();
    if (session.revoked) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    if (!same(current.Id, id) || current.Type !== 'Episode' || !jellyfinId.test(current.SeriesId)) {
      return send(res, 200, { next: null });
    }
    const query = new URLSearchParams({ userId: session.userId, startItemId: id, limit: '2',
      isMissing: 'false', enableImages: 'false', enableUserData: 'false' });
    const page = await requestJson(jellyfinBase + '/Shows/' + current.SeriesId + '/Episodes?' + query, options);
    if (session.revoked) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    const [anchor, next] = page.Items || [];
    const valid = same(anchor?.Id, id) && next?.Type === 'Episode' && !next.IsMissing && !next.IsVirtualItem &&
      same(next.SeriesId, current.SeriesId) && jellyfinId.test(next.Id) && !same(next.Id, id);
    return send(res, 200, { next: valid ? catalogueCards(session, [next])[0] : null });
  }
  if (req.method === 'GET' && url.pathname === '/api/jellyfin/catalogue') return jellyfinCatalogue(req, res, url);
  if (req.method === 'GET' && url.pathname.startsWith('/api/jellyfin/poster/')) {
    const id = url.pathname.split('/').at(-1);
    if (jellyfinId.test(id)) return jellyfinPoster(req, res, id);
  }
  if (url.pathname === '/api/jellyfin/search') {
    const session = sessionFor(req);
    if (!session) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    const progress = url.searchParams.get('progress') === '1';
    const term = (url.searchParams.get('q') || '').trim();
    if (!term) return send(res, 200, { items: [] });
    if (term.length > 180) return send(res, 400, { error: 'Search is limited to 180 characters.' });
    const start = url.searchParams.get('start') ?? '0';
    if (!/^\d{1,7}$/.test(start)) return send(res, 400, { error: 'Invalid search offset.' });
    const query = new URLSearchParams({
      userId: session.userId, SearchTerm: term, Recursive: 'true', IncludeItemTypes: 'Movie,Series,Episode',
      EnableImageTypes: 'Primary',
      StartIndex: start, Limit: '30', EnableUserData: String(progress),
    });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const data = await requestJson(jellyfinBase + '/Items?' + query, {
      headers: { Authorization: authHeader(session) }, signal: controller.signal,
    });
    if (session.revoked) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    // Retain the field names used by already-open clients. Never forward the
    // complete upstream DTO (media sources, provider IDs or server paths).
    const results = data.Items || [];
    const next = Number(start) + results.length;
    const items = catalogueCards(session, results, progress).map(card => ({
      Id: card.id, Name: card.name, Type: card.type, IndexNumber: card.episode,
      ProductionYear: card.year, SeriesName: card.series, ParentIndexNumber: card.season,
      image: card.image, resumeAt: card.resumeAt, duration: card.duration,
    }));
    return send(res, 200, { items, next: results.length && next < data.TotalRecordCount ? next : null });
  }
  if (url.pathname.startsWith('/api/jellyfin/playback/')) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Use GET to open a stream.' }, { allow: 'GET' });
    const session = sessionFor(req);
    if (!session) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    const itemId = url.pathname.split('/').at(-1);
    if (!/^[\da-f-]{8,}$/i.test(itemId)) return send(res, 400, { error: 'Invalid Jellyfin item id.' });
    const conversion = url.searchParams.get('conversion');
    if (conversion && !['aac', 'opus'].includes(conversion)) return send(res, 400, { error: 'Invalid Jellyfin conversion.' });
    const firstSource = url.searchParams.get('source') ?? '0';
    if (!/^\d{1,6}$/.test(firstSource)) return send(res, 400, { error: 'Invalid Jellyfin source.' });
    const audio = url.searchParams.get('audio');
    const preference = url.searchParams.get('language');
    const version = url.searchParams.get('version');
    const exclude = url.searchParams.get('exclude');
    const lighter = url.searchParams.get('lighter') === '1';
    if ([version, exclude].some(v => v !== null && !/^[A-Za-z0-9_-]{24}$/.test(v)) || (lighter && !version)) {
      return send(res, 400, { error: 'Invalid Jellyfin version.' });
    }
    if ((audio !== null && (!/^\d{1,5}$/.test(audio) || Number(audio) > 65535)) ||
        (preference !== null && !/^[a-z]{2,3}(?:[-_][a-z0-9]{2,8}){0,2}$/i.test(preference))) {
      return send(res, 400, { error: 'Invalid audio track.' });
    }
    const language = preference ? audioLanguage(preference) : undefined;
    const requested = audio === null ? undefined : Number(audio);
    const quality = url.searchParams.get('quality');
    if (quality !== null && quality !== '480') return send(res, 400, { error: 'Invalid playback quality.' });
    const bandwidthSaver = quality === '480';
    const limits = bandwidthSaver ? jellyfinQuality.saver : jellyfinQuality.preferred;
    const bitrate = limits.bitrate;
    const profile = {
      ...jellyfinDeviceProfile,
      MaxStreamingBitrate: bitrate,
      MaxStaticBitrate: bitrate,
      TranscodingProfiles: conversion === 'opus'
        ? jellyfinDeviceProfile.TranscodingProfiles.map(entry => ({ ...entry, AudioCodec: 'opus' }))
        : jellyfinDeviceProfile.TranscodingProfiles,
      CodecProfiles: [{
        Type: 'Video', Codec: 'h264',
        Conditions: [
          { Condition: 'LessThanEqual', Property: 'Width', Value: String(limits.width), IsRequired: bandwidthSaver },
          { Condition: 'LessThanEqual', Property: 'Height', Value: String(limits.height), IsRequired: bandwidthSaver },
        ],
      }],
    };
    const force = conversion ? {
      EnableDirectPlay: false, EnableDirectStream: false, AllowVideoStreamCopy: false, AllowAudioStreamCopy: false,
    } : bandwidthSaver ? { EnableDirectStream: false, AllowVideoStreamCopy: false } : {};
    if (playbackLookups >= maxPlaybackLookups) {
      return send(res, 503, { error: 'Jellyfin is already looking up other titles. Press Play again shortly.' }, { 'retry-after': '3' });
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    let data;
    playbackLookups++;
    try {
      data = await requestJson(`${jellyfinBase}/Items/${encodeURIComponent(itemId)}/PlaybackInfo?UserId=${encodeURIComponent(session.userId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'Authorization': authHeader(session) },
        body: JSON.stringify({ DeviceProfile: profile, MaxStreamingBitrate: bitrate, MaxAudioChannels: 2,
          AudioStreamIndex: version ? undefined : requested, ...force }),
        timeout: 65_000, signal: controller.signal, limit: maxPlaybackInfoBytes,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.code === 'JSON_TOO_LARGE') return send(res, 502, { error: 'Jellyfin returned too much source data. Limit the number of provider results for this title.' });
      if (error.name === 'TimeoutError') return send(res, 504, { error: 'Jellyfin timed out looking up sources. Gelato or AIOStreams may still be searching. Try again.' });
      if ([401, 403].includes(error.status)) return send(res, error.status, { error: 'Jellyfin refused this playback request. Check the account and its playback permissions.' });
      if (error.status === 404) return send(res, 404, { error: 'Jellyfin could not find this title.' });
      return send(res, 502, { error: 'Jellyfin could not finish looking up sources. Check Gelato or AIOStreams if this is an online title.' });
    } finally {
      playbackLookups--;
    }
    if (controller.signal.aborted) return;
    if (session.revoked) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    const sources = data.MediaSources || [];
    if (!sources.length) return send(res, 404, { error: 'Jellyfin found no sources for this title. For Gelato titles, check whether AIOStreams can find a stream.' });
    const key = randomBytes(24).toString('base64url');
    const fits = candidate => fitsJellyfinQuality(candidate, limits, bandwidthSaver);
    const canDirect = candidate => !conversion && candidate.SupportsDirectPlay && candidate.Id && fits(candidate);
    const canUse = candidate => Boolean(canDirect(candidate) ||
      (candidate.SupportsTranscoding && candidate.TranscodingUrl));
    const candidates = playbackSources(sources, { session, itemId, first: Number(firstSource),
      version, exclude, lighter, requested, language, canUse });
    for (const [slot, candidate] of candidates.entries()) {
      const { source, index, tracks } = candidate;
      if (!version && requested !== undefined && tracks.audioIndex === undefined) {
        return send(res, 400, { error: 'This audio track is no longer available.' });
      }
      const direct = canDirect(source) && !(tracks.audioIndex != null && tracks.audioOrdinal == null);
      const remote = source.IsRemote || source.Protocol === 'Http';
      let hls;
      if ((!direct || remote) && source.SupportsTranscoding && source.TranscodingUrl) {
        try {
          hls = createJellyfinHls(jellyfinBase, itemId, key, source.TranscodingUrl, {
            deviceId: session.deviceId, playSessionId: data.PlaySessionId, audioIndex: tracks.audioIndex, quality: limits,
            encodeVideo: Boolean(conversion || bandwidthSaver || !fits(source)),
          });
          // Jellyfin needs this identity to stop only this stream's encoder.
          if (!hls.play.playSessionId) hls = undefined;
        } catch {
          if (!direct) continue;
        }
      }
      if (!hls && !direct) continue;
      const next = candidates[slot + 1];
      const selection = {
        ...tracks, audioOrdinal: hls ? undefined : tracks.audioOrdinal,
        itemId, grant: key, sourceIndex: index, version: candidate.key,
        nextSource: next?.index ?? null, nextVersion: next?.key,
        hasLighter: Boolean(hls && !lighter && hasLighterSource(candidates, candidate)),
        duration: Number(source.RunTimeTicks || 0) / 10_000_000,
        sourceHeight: source.MediaStreams?.find(stream => stream.Type === 'Video')?.Height,
        sourceBitrate: source.Bitrate,
      };
      if (session.media.size >= 32) {
        void releaseMedia(session, session.media.keys().next().value).catch(() => {});
        if (session.media.size >= 32) {
          return send(res, 503, { error: 'Waiting for Jellyfin to release an earlier stream. Try again.' }, { 'retry-after': '3' });
        }
      }
      const grant = {
        controller: new AbortController(), activeReads: 0, idleSince: Date.now(),
        itemId: hls?.play.itemId ?? itemId, mediaSourceId: source.Id, duration: selection.duration,
        playSessionId: hls?.play.playSessionId ?? data.PlaySessionId,
        subtitleTracks: tracks.subtitleTracks, audioIndex: tracks.audioIndex,
      };
      if (hls) {
        session.media.set(key, { ...hls.play, ...grant });
        return send(res, 200, { ...selection, streamUrl: hls.streamUrl, serverTranscoding: true });
      }
      const streamPath = '/Videos/' + encodeURIComponent(itemId) + '/stream';
      const query = new URLSearchParams({ static: 'true', mediaSourceId: source.Id, deviceId: session.deviceId, container: source.Container || 'mp4' });
      if (data.PlaySessionId) query.set('PlaySessionId', data.PlaySessionId);
      session.media.set(key, { ...grant, path: streamPath, url: jellyfinBase + streamPath + '?' + query });
      return send(res, 200, { ...selection, streamUrl: '/jf' + streamPath + '?play=' + key, serverTranscoding: false });
    }
    if (lighter) return send(res, 409, { error: 'No lighter version with compatible audio is available.' });
    return send(res, 415, { error: bandwidthSaver
      ? 'Jellyfin could not prepare a stream within the 480p limit. Try 720p preferred.'
      : 'Jellyfin could not prepare a compatible stream within the 720p preference.' });
  }
  if (url.pathname === '/api/youtube/search') {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q) return send(res, 200, { items: [] });
    if (q.length > 180) return send(res, 400, { error: 'Search is limited to 180 characters.' });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const items = await searchYouTube(q, controller.signal);
    if (!controller.signal.aborted) return send(res, 200, { items });
    return;
  }
  if (url.pathname === '/api/youtube/library' && req.method === 'GET') {
    if (!signedInYoutube) return send(res, 404, { error: 'Signed-in YouTube is unavailable.' });
    const view = url.searchParams.get('view');
    const q = (url.searchParams.get('q') || '').trim();
    if (!libraryViews.has(view) || q.length > 180 || (view === 'search') !== Boolean(q)) {
      return send(res, 400, { error: 'Invalid YouTube library request.' });
    }
    const signal = new AbortController();
    res.once('close', () => signal.abort());
    const query = new URLSearchParams(q ? { view, q } : { view });
    const upstream = await fetch(`http://127.0.0.1:${capturePort}/capture/youtube-library?${query}`, {
      redirect: 'error', signal: AbortSignal.any([signal.signal, AbortSignal.timeout(32_000)]),
    });
    return send(res, upstream.status, await upstream.json());
  }
  if (url.pathname.startsWith('/api/youtube/streams/')) {
    const id = url.pathname.split('/').at(-1);
    if (!/^[\w-]{11}$/.test(id)) return send(res, 400, { error: 'Invalid YouTube video id.' });
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    try {
      const quality = url.searchParams.get('quality');
      if (quality !== null && !['480', 'audio'].includes(quality)) return send(res, 400, { error: 'Invalid playback quality.' });
      const streams = await getYouTubeStreams(id, controller.signal, quality === '480' ? 480 : undefined, quality === 'audio',
        url.searchParams.get('reuse') === '1',
        { opus: url.searchParams.get('opus') === '1', recovery: url.searchParams.get('recovery') === '1' });
      if (!controller.signal.aborted) return send(res, 200, streams);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      res.off('close', cancel);
    }
    return;
  }
  if (url.pathname.startsWith('/api/youtube/sponsors/')) {
    const id = url.pathname.split('/').at(-1);
    if (!/^[\w-]{11}$/.test(id)) return send(res, 400, { error: 'Invalid YouTube video id.' });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const segments = await getSponsors(id, controller.signal);
      if (!controller.signal.aborted) return send(res, 200, { segments });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
    return;
  }
  if (url.pathname.startsWith('/api/youtube/media/')) {
    lastYouTubeRead = performance.now();
    return proxyYouTube(req, res, url.pathname.split('/').at(-1));
  }
  if (url.pathname.startsWith('/jf/')) {
    const session = sessionFor(req);
    if (!session) return send(res, 401, { error: 'Sign in to Jellyfin.' });
    // Never accept an arbitrary upstream URL: only fixed paths under the configured
    // Jellyfin origin are proxied. Authorization is added server-side.
    const upstreamPath = url.pathname.slice(4);
    const hls = jellyfinHlsRoute.exec(url.pathname);
    if (!['GET', 'HEAD'].includes(req.method) || (!hls && !/^Videos\/[\da-f-]{8,}\/stream$/i.test(upstreamPath))) return send(res, 403, { error: 'Unsupported media request.' });
    const stream = session.media.get(hls?.[1] || url.searchParams.get('play'));
    const streamUrl = hls ? stream?.resources?.get(hls[2]) : stream?.path === '/' + upstreamPath ? stream.url : null;
    if (!streamUrl || stream.controller.signal.aborted) return send(res, 404, { error: 'Open this item again to start its playback session.' });
    const playlist = hls?.[2].endsWith('.m3u8');
    const headers = { 'Authorization': authHeader(session) };
    for (const key of ['range', 'if-range', 'accept', 'content-type']) if (!playlist && req.headers[key]) headers[key] = req.headers[key];
    const controller = new AbortController();
    const readsMedia = req.method === 'GET';
    if (readsMedia) {
      stream.activeReads++;
      if (hls) stream.started = true;
    }
    const directIdle = hls ? null : setTimeout(() => {
      controller.abort(new DOMException('Jellyfin media idle timeout.', 'TimeoutError'));
    }, directMediaIdleMs).unref();
    res.once('close', () => {
      clearTimeout(directIdle);
      if (readsMedia && --stream.activeReads === 0) stream.idleSince = Date.now();
      controller.abort();
    });
    const signals = [controller.signal, stream.controller.signal];
    if (hls) signals.push(AbortSignal.timeout(70_000));
    const signal = AbortSignal.any(signals);
    const lookupStart = performance.now();
    let upstream;
    try {
      upstream = await fetch(streamUrl, { method: req.method, headers, redirect: 'manual', signal });
    } catch (error) {
      if (stream.controller.signal.aborted && !res.destroyed) return send(res, 410, { error: 'This playback session has ended.' });
      throw error;
    }
    directIdle?.refresh();
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel();
      return send(res, 502, { error: 'Jellyfin returned a media redirect that OpenPlay cannot proxy.' });
    }
    if (playlist && upstream.ok && req.method === 'GET') {
      const rewritten = await rewriteJellyfinPlaylist(upstream, streamUrl, stream);
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'private, no-store' });
      return res.end(rewritten);
    }
    const responseHeaders = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': mediaPolicy };
    // Separate upstream segment preparation from time spent delivering it to the browser.
    if (hls && upstream.ok) responseHeaders['server-timing'] = 'jellyfin;dur=' + Math.round(performance.now() - lookupStart);
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) if (upstream.headers.has(key)) responseHeaders[key] = upstream.headers.get(key);
    if (upstream.headers.has('content-encoding')) delete responseHeaders['content-length']; // Fetch decodes the body.
    res.writeHead(upstream.status, responseHeaders);
    if (req.method === 'HEAD' || !upstream.body) return res.end();
    try {
      const body = Readable.fromWeb(upstream.body);
      if (hls && stream.firstFragments?.has(hls[2]) && (upstream.status === 200 ||
          (upstream.status === 206 && /^bytes 0-/.test(upstream.headers.get('content-range') ?? '')))) {
        await pipeline(body, normalizeJellyfinFragment, res, { signal });
      } else if (!directIdle) {
        await pipeline(body, res);
      } else {
        const activity = new Transform({
          transform(chunk, _encoding, callback) {
            directIdle.refresh();
            callback(null, chunk);
          },
        });
        await pipeline(body, activity, res, { signal });
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
    return;
  }
  return send(res, 404, { error: 'Not found' });
}

const apiOnly = process.argv.includes('--api-only');
async function proxyCapture(req, res) {
  if (!localCapture) return send(res, 404, { error: 'Not found' });
  const hostHeader = req.headers.host || '';
  if (!/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(hostHeader) || !sameOriginRequest(req)) {
    return send(res, 403, { error: 'Local access only.' });
  }
  const url = new URL(req.url, `http://${hostHeader}`);
  const media = /^\/capture\/(?:status|index\.m3u8|init\.mp4|seg\d{5}\.m4s)$/.test(url.pathname);
  const control = /^\/capture\/(?:control|start|stop)$/.test(url.pathname);
  if (!((req.method === 'GET' && media) || (req.method === 'POST' && control))) return send(res, 404, { error: 'Not found' });
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const options = {
    method: req.method, redirect: 'error',
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]), headers: { 'accept-encoding': 'identity' },
  };
  if (req.method === 'POST') {
    if (req.headers.origin !== `http://${hostHeader}` || req.headers['content-type']?.split(';')[0] !== 'application/json') return send(res, 403, { error: 'Same-origin JSON required.' });
    let body;
    try { body = await readJson(req, 512); } catch { return send(res, 400, { error: 'Invalid request.' }); }
    if (!body || Array.isArray(body) || typeof body !== 'object') return send(res, 400, { error: 'Invalid request.' });
    Object.assign(options.headers, { origin: 'http://127.0.0.1:5173', 'content-type': 'application/json' });
    options.body = JSON.stringify(body);
  }
  const upstream = await fetch(`http://127.0.0.1:${capturePort}${url.pathname}`, options);
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': mediaPolicy };
  for (const name of ['content-type', 'content-length']) if (upstream.headers.has(name)) headers[name] = upstream.headers.get(name);
  if (upstream.headers.has('content-encoding')) delete headers['content-length'];
  res.writeHead(upstream.status, headers);
  if (!upstream.body) return res.end();
  await pipeline(Readable.fromWeb(upstream.body), res);
}
const hashedAssetPath = /^\/assets\/[\w-]+-[\w-]{8}\.(?:js|css)$/;

function assetEncodings(header) {
  const weights = new Map();
  for (const item of (header || '').split(',')) {
    const match = /^([\w-]+|\*)(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(item.trim());
    if (match) weights.set(match[1].toLowerCase(), match[2] === undefined ? 1 : Number(match[2]));
  }
  const wildcard = weights.get('*');
  // Without an explicit weight, identity is the fallback to accepted compressed variants.
  const identity = weights.get('identity') ?? (wildcard === 0 ? 0 : Number.EPSILON);
  return [
    { coding: 'br', suffix: '.br', weight: weights.get('br') ?? wildcard ?? 0 },
    { coding: 'gzip', suffix: '.gz', weight: weights.get('gzip') ?? wildcard ?? 0 },
    { suffix: '', weight: identity },
  ].filter(item => item.weight > 0).sort((a, b) => b.weight - a.weight);
}

async function staticFile(file) {
  const details = await stat(file).catch(error => {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    return null;
  });
  return details?.isFile() ? details : null;
}

const server = http.createServer(async (req, res) => {
  try {
    if (shuttingDown) return send(res, 503, { error: 'OpenPlay is restarting.' }, { connection: 'close' });
    if (req.url.startsWith('/capture/')) return await proxyCapture(req, res);
    if (req.url.startsWith('/api/') || req.url.startsWith('/jf/')) return await route(req, res);
    if (apiOnly) return send(res, 404, { error: 'Not found' });
    if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, { error: 'Method not allowed' }, { allow: 'GET, HEAD' });
    let requestPath;
    try { requestPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
    catch { return send(res, 400, { error: 'Invalid path' }); }
    const file = path.join(dist, requestPath === '/' ? 'index.html' : requestPath);
    if (file !== dist && !file.startsWith(dist + path.sep)) return send(res, 403, { error: 'Forbidden' });
    if (/\.(?:br|gz)$/.test(requestPath)) return send(res, 404, { error: 'Not found' });
    const details = await staticFile(file);
    if (!details) return send(res, 404, { error: 'Not found' });
    const extension = path.extname(file);
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
      '.m3u8': 'application/vnd.apple.mpegurl', '.mp4': 'video/mp4', '.m4s': 'video/mp4' };
    const hashedAsset = hashedAssetPath.test(requestPath);
    let representation = { suffix: '', details };
    if (hashedAsset) {
      representation = null;
      for (const encoding of assetEncodings(req.headers['accept-encoding'])) {
        const variant = encoding.suffix ? await staticFile(file + encoding.suffix) : details;
        if (variant) {
          representation = { ...encoding, details: variant };
          break;
        }
      }
      if (!representation) return send(res, 406, { error: 'No acceptable asset encoding' }, { vary: 'Accept-Encoding' });
    }
    if (res.destroyed) return;
    const handle = req.method === 'HEAD' ? null : await open(file + representation.suffix, 'r');
    try {
      const served = handle ? await handle.stat() : representation.details;
      if (res.destroyed) return;
      if (!served.isFile()) return send(res, 404, { error: 'Not found' });
      res.writeHead(200, {
        'content-type': types[extension] || 'application/octet-stream',
        'content-length': served.size,
        ...(hashedAsset ? { vary: 'Accept-Encoding' } : {}),
        ...(representation.coding ? { 'content-encoding': representation.coding } : {}),
        'cache-control': hashedAsset ? 'private, max-age=31536000, immutable' : 'no-cache',
        'content-security-policy': documentPolicy,
        'x-content-type-options': 'nosniff',
      });
      if (!handle) return res.end();
      await pipeline(handle.createReadStream(), res);
    } finally {
      await handle?.close();
    }
  } catch (error) {
    if (res.destroyed) return;
    if (error?.statusCode === 503) return send(res, 503, { error: error.message }, { 'retry-after': String(error.retryAfter ?? 3) });
    const message = error instanceof Error ? error.message : 'Unexpected server error';
    if (res.headersSent) { res.destroy(); return; }
    if (error?.status === 401 && /^\/api\/jellyfin\/(catalogue|search)(?:[?]|$)/.test(req.url)) {
      return send(res, 401, { error: 'Jellyfin rejected this request. Check your sign-in.' });
    }
    if (message.includes('timeout') || message.includes('abort')) return send(res, 504, { error: 'Upstream timed out.' });
    return send(res, 502, { error: /^(YouTube extraction failed|YouTube extractor is not installed|YouTube refused|No compatible|Live streams are not supported|SponsorBlock is unavailable|Upstream returned HTTP)/.test(message) ? message : 'Request failed. Check the configured upstream service.' });
  }
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(sessionSweep);
  clearInterval(sessionCheckpoint);
  server.close();
  checkpointSessions();
  for (const id of sessions.keys()) revokeSession(id);
  server.closeAllConnections();
  // Leave time for the runtime's termination deadline after aborting media reads.
  const deadline = setTimeout(() => {
    console.warn('Jellyfin encoding cleanup exceeded the shutdown deadline.');
    process.exit(0);
  }, 8000);
  const results = await Promise.allSettled(pendingEncodingStops);
  clearTimeout(deadline);
  if (results.some(result => result.status === 'rejected')) {
    console.warn('Jellyfin did not confirm all encoding cleanup before shutdown.');
  }
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
server.listen(port, host, () => console.log(`Local Media API listening on http://${host}:${port}`));
