import { extractorCommand } from './extractor-command.mjs';
import { parseYouTubeVod, validStream, youtubeManifest } from './youtube-hls.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';
const exec = promisify(execFile);
const python = process.env.YTDLP_PYTHON || (process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const entries = new Map();
const idleTtl = 45 * 60 * 1000;
const sponsorBase = process.env.SPONSORBLOCK_BASE || 'https://sponsor.ajay.app';
const idPattern = /^[\w-]{11}$/;
const categories = ['sponsor','selfpromo','interaction','intro','outro','preview','filler','music_offtopic'];
const lookupBudgets = { search: 20_000, playback: 16_000 };
const activeLookups = new Set();

function busyLookup() {
  return Object.assign(new Error('YouTube is busy. Try again shortly.'), { statusCode: 503 });
}

async function withLookupSlot(kind, signal, operation) {
  signal?.throwIfAborted();
  if (activeLookups.has(kind)) throw busyLookup();
  activeLookups.add(kind);
  const deadline = AbortSignal.timeout(lookupBudgets[kind]);
  try {
    return await operation(signal ? AbortSignal.any([signal, deadline]) : deadline);
  } finally {
    activeLookups.delete(kind);
  }
}

async function extract(target, flat, signal) {
  const { command, args } = extractorCommand(target, { flat, python, container: process.env.YOUTUBE_BROWSER_CONTAINER || '', profile: process.env.YOUTUBE_FIREFOX_PROFILE === '1' });
  signal.throwIfAborted();
  const pending = exec(command, args, { maxBuffer: 24 * 1024 * 1024, windowsHide: true, signal, killSignal: 'SIGKILL' });
  // execFile can reject on abort before its child has closed.
  const closed = new Promise(resolve => pending.child.once('close', resolve));
  try {
    const { stdout } = await pending;
    return JSON.parse(stdout);
  } catch (error) {
    signal.throwIfAborted();
    if (command === 'docker' && error.code === 75) throw busyLookup();
    if (error.code === 'ENOENT') throw new Error('YouTube extractor is not installed. See the setup instructions.');
    throw new Error('YouTube extraction failed or timed out. Try another video.');
  } finally {
    await closed;
  }
}
// Keep probes, revalidation and range reads consistent. Never forward
// credentials, cookies, routing or range headers from extractor metadata.
function mediaHeaders(format) {
  const headers = { 'user-agent': 'Python-urllib/3.12' };
  for (const [key, value] of Object.entries(format.http_headers ?? {})) {
    const name = key.toLowerCase();
    if (['user-agent', 'accept', 'accept-language'].includes(name) &&
        typeof value === 'string' && /^[\x20-\x7e]{1,512}$/.test(value)) headers[name] = value;
  }
  return headers;
}
function register(format) {
  if (!validStream(format.url)) throw new Error('Unsupported YouTube media host.');
  return grantMedia({ url: format.url, http_headers: mediaHeaders(format) });
}
function grantMedia(entry) {
  for (const [key, value] of entries) if (value.expires < Date.now()) entries.delete(key);
  if (entry.hls) {
    const playlists = [...entries].filter(([, row]) => row.hls);
    if (playlists.length >= 8) entries.delete(playlists[0][0]);
  }
  while (entries.size >= 200) entries.delete(entries.keys().next().value);
  const key = randomBytes(24).toString('base64url');
  entries.set(key, { ...entry, expires: Date.now() + idleTtl });
  return `/api/youtube/media/${key}`;
}
export async function searchYouTube(query, signal) {
  return withLookupSlot('search', signal, async lookupSignal => {
    const data = await extract(`ytsearch12:${query}`, true, lookupSignal);
    return (data.entries || []).filter(x => x && idPattern.test(x.id || '')).map(x => ({ id:x.id, title:x.title || 'Untitled', uploader:x.channel || x.uploader || '', duration:x.duration || 0, live:x.is_live === true || x.live_status === 'is_live' }));
  });
}

export function pickVideoCandidates(formats, maxHeight = 1080) {
  const usable = formats.filter(format => format.ext === 'mp4' && /^avc1/.test(format.vcodec || '') &&
    Number.isFinite(format.height) && format.height > 0 && format.height <= maxHeight);
  const budget = maxHeight === 480 ? 2100 : 4000;
  const bitrate = format => Number.isFinite(format.tbr) && format.tbr > 0
    ? format.tbr + (format.acodec === 'none' ? 192 : 0) : 0;
  const bitrateClass = rate => rate === 0 ? 1 : rate <= budget ? 0 : 2;
  const recommended = format => format.height >= 480 && format.height <= 720;
  const tiers = [
    usable.filter(format => recommended(format) && !(format.fps > 30)),
    usable.filter(format => recommended(format) && format.fps > 30),
    usable.filter(format => format.height > 720),
    usable.filter(format => format.height < 480),
  ];
  for (const tier of tiers) {
    tier.sort((a, b) => {
      const aRate = bitrate(a), bRate = bitrate(b);
      return b.height - a.height || (a.fps > 30) - (b.fps > 30) ||
        bitrateClass(aRate) - bitrateClass(bRate) ||
        (aRate > budget ? aRate - bRate :
          (b.acodec !== 'none') - (a.acodec !== 'none') || bRate - aRate);
    });
  }
  const seenUrls = new Set();
  const distinctTiers = tiers.map(tier => tier.filter(format => {
    if (!format.url) return true;
    if (seenUrls.has(format.url)) return false;
    seenUrls.add(format.url);
    return true;
  }));
  const ranked = distinctTiers.flat();
  // Keep a standard 480p alternative even if there are many 720p representations.
  const firstPass = distinctTiers.flatMap(tier => tier.slice(0, 1));
  const fallback480 = ranked.find(format => format.height === 480);
  if (fallback480) firstPass.push(fallback480);
  const selected = new Set([...new Set([...firstPass, ...ranked])].slice(0, 6));
  return ranked.filter(format => selected.has(format));
}

// Keep references to existing opaque grants only. A resume must recheck
// each track, and the viewer always gets independent, newly issued grants.
const recent = new Map();
// The Firefox file relay can't consume segmented VOD. Retain only the two
// eligible playlist references from a failed lookup, never a browser profile
// or a response body. Fetch and validate both on an explicit recovery.
const watchFallbacks = new Map();
const refusals = new Map();
const refusalWindow = 45000;
async function reuseMedia(key, signal, stats) {
  const row = recent.get(key);
  if (!row) return;
  const { media, expires } = row;
  const tracks = [media.streamUrl, media.audioUrl].filter(Boolean)
    .map(path => entries.get(path.split('/').at(-1)));
  if (expires > Date.now() && tracks.every(track => track && track.expires > Date.now())) {
    const check = AbortSignal.any([signal, AbortSignal.timeout(900)]);
    const ok = await Promise.all(tracks.map(track => probeFormat(track, check, stats).catch(() => false)));
    signal.throwIfAborted();
    if (ok.every(Boolean) && recent.get(key) === row) {
      return { ...media, streamUrl: register(tracks[0]), audioUrl: tracks[1] ? register(tracks[1]) : null };
    }
  }
  recent.delete(key);
}

export async function getYouTubeStreams(id, signal, maxHeight, audioOnly = false, reuse = false, capabilities = {}) {
  if (!idPattern.test(id)) throw new TypeError('Invalid YouTube video id.');
  return withLookupSlot('playback', signal, async lookupSignal => {
    const key = id + '/' + (maxHeight ?? 1080);
    if (!audioOnly && !reuse && capabilities.recovery) {
      const saved = watchFallbacks.get(key);
      watchFallbacks.delete(key);
      if (saved?.expires > Date.now()) {
        const vod = await resolveVod(saved.pair, lookupSignal);
        if (vod) return { ...saved.info, ...vod };
      }
      // A working relay can have a transient Firefox failure. Recheck
      // its files before spending the entire audio reserve on extraction.
      if (capabilities.opus || recent.get(key)?.media.audioContainer !== 'webm') {
        const cached = await reuseMedia(key, lookupSignal);
        if (cached) return cached;
      }
    }
    if (audioOnly || !reuse) return resolveYouTubeStreams(id, lookupSignal, maxHeight,
      { audioOnly, opus: !audioOnly && capabilities.opus, hls: !audioOnly });
    const last = refusals.get(key);
    const repeated = last && last.until > Date.now();
    if (repeated && last.twice) {
      console.info('Firefox media lookup skipped after repeated HTTP 403 responses');
      throw Object.assign(new Error('Media temporarily unavailable. Use signed-in Firefox.'), {
        statusCode: 503, retryAfter: Math.ceil((last.until - Date.now()) / 1000),
      });
    }
    refusals.delete(key);
    const start = performance.now();
    const stats = { denied: 0, probes: 0 };
    let outcome = 'failed';
    try {
      const cached = await reuseMedia(key, lookupSignal, stats);
      if (cached) {
        outcome = 'revalidated';
        return cached;
      }
      const media = await resolveYouTubeStreams(id, lookupSignal, maxHeight, { opus: true, stats, relayKey: key });
      outcome = 'fresh';
      // Never pin a lower quality fallback when the relay asks for an upgrade.
      if (media.height >= (maxHeight ?? 720)) {
        while (recent.size >= 8) recent.delete(recent.keys().next().value);
        recent.set(key, { media: { ...media }, expires: Date.now() + 300000 });
      }
      return media;
    } catch (error) {
      // Keep the normal retry. Only suppress further relay lookups when
      // every probed track was denied on two successive attempts.
      if (!lookupSignal.aborted && stats.probes > 0 && stats.denied === stats.probes) {
        while (refusals.size >= 16) refusals.delete(refusals.keys().next().value);
        refusals.set(key, { until: Date.now() + refusalWindow, twice: Boolean(repeated) });
      }
      throw error;
    } finally {
      console.info('Firefox media lookup', JSON.stringify({ outcome, ...stats, totalMs: Math.round(performance.now() - start) }));
    }
  });
}

function originalAudio(format) {
  return format.language_preference === 10 || /\boriginal\b/i.test(format.format_note || '');
}

async function loadPlaylist(format, signal) {
  const headers = mediaHeaders(format);
  let url = format.url;
  for (let redirects = 0; redirects < 4 && validStream(url); redirects++) {
    const response = await upstreamRequest(url, 'GET', headers, signal);
    if (response.statusCode !== 200) {
      response.destroy();
      if (![301, 302, 303, 307, 308].includes(response.statusCode) || !response.headers.location) break;
      url = new URL(response.headers.location, url).href;
      continue;
    }
    const parts = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw new Error('YouTube playlist too large.');
      parts.push(chunk);
    }
    return { headers, segments: parseYouTubeVod(Buffer.concat(parts).toString('utf8')) };
  }
  throw new Error('YouTube playlist unavailable.');
}

function selectVod(formats, maxHeight, allowed) {
  const hls = formats.filter(f => f.protocol === 'm3u8_native' && validStream(f.url));
  const [video] = pickVideoCandidates(hls.filter(f => f.acodec === 'none'), maxHeight);
  const [audio] = hls.filter(f => f.vcodec === 'none' && f.ext === 'mp4' && allowed(f) &&
    (!f.acodec || /^mp4a\./.test(f.acodec))).sort((a, b) =>
    Number(/\bhigh\b/i.test(b.format_note)) - Number(/\bhigh\b/i.test(a.format_note)) || (b.tbr || 0) - (a.tbr || 0));
  if (!video || !audio) return;
  const reference = f => ({ url: f.url, http_headers: mediaHeaders(f) });
  return { video: { ...reference(video), height: video.height, tbr: video.tbr }, audio: reference(audio) };
}

async function resolveVod({ video, audio }, signal) {
  const controller = new AbortController();
  const deadline = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(5000)]);
  try {
    const [v, a] = await Promise.all([loadPlaylist(video, deadline), loadPlaylist(audio, deadline)]);
    signal.throwIfAborted();
    const bandwidth = Math.ceil((Number.isFinite(video.tbr) && video.tbr > 0 ? video.tbr + 192 : 4000) * 1000);
    return { streamUrl: grantMedia({ hls: { v, a, bandwidth } }), height: video.height, audioUrl: null, hls: true };
  } catch {
    signal.throwIfAborted();
  } finally {
    controller.abort();
  }
}

async function resolveYouTubeStreams(id, signal, maxHeight, { audioOnly, opus, hls, stats, relayKey }) {
  const started = performance.now();
  const data = await extract(`https://www.youtube.com/watch?v=${id}`, false, signal);
  if (stats) stats.extractMs = Math.round(performance.now() - started);
  if (data.is_live || data.live_status === 'is_live') throw new Error('Live streams are not supported yet.');
  const extracted = data.formats || [];
  // Consider all tracks, including originals only offered in a different codec.
  const hasOriginal = extracted.some(f => f.acodec && f.acodec !== 'none' && originalAudio(f));
  const allowed = f => hasOriginal ? originalAudio(f) :
    f.language_preference !== -10 && !/\b(?:dubbed|descriptive)\b/i.test(f.format_note || '');
  const formats = extracted.filter(f => f.protocol === 'https' && validStream(f.url));
  const videos = pickVideoCandidates(formats.filter(f => f.acodec === 'none' || allowed(f)), maxHeight);
  const audioFormats = formats.filter(f => f.vcodec === 'none' && allowed(f) &&
    (hasOriginal || !/-\d+$/.test(f.format_id || '')));
  const ranked = [...new Map(audioFormats.map(f => [f.url, f])).values()].sort((a,b) => (b.abr || 0)-(a.abr || 0));
  const audios = ranked.filter(f => f.ext === 'm4a' && /^mp4a\.40\.2(?:\.|$)/.test(f.acodec || ''));
  // A usable video can outlive both AAC representations. Keep the same
  // original-language filter and probe budget for capable split players.
  if (opus) audios.push(...ranked.filter(f => f.ext === 'webm' && f.acodec === 'opus'));
  if (audioOnly) {
    for (const track of audios.slice(0, 4)) {
      if (await probeFormat(track, signal)) {
        signal.throwIfAborted();
        return { id, title: data.title || 'YouTube', duration: data.duration || 0, streamUrl: register(track), audioOnly: true };
      }
    }
    throw new Error('No compatible audio-only track is available for this video.');
  }
  let audio;
  let video;
  let firstAudioProbe;
  const speculative = new AbortController();
  let pending;
  try {
    // After the preferred video fails, try remaining candidates in pairs.
    // Respect ranking even if the lower-quality response wins the race.
    for (const [index, candidate] of videos.entries()) {
      const split = candidate.acodec === 'none';
      const current = pending;
      pending = undefined;
      if (split && (audio === null || !audios.length)) {
        if (current) await current;
        continue;
      }
      const videoProbe = current ?? probeFormat(candidate, signal, stats);
      const next = videos[index + 1];
      if (index > 0 && !current && next && (next.acodec !== 'none' || (audio !== null && audios.length))) {
        pending = probeFormat(next, AbortSignal.any([signal, speculative.signal]), stats).catch(() => false);
      }
      if (split && !firstAudioProbe) {
        const audioSignal = AbortSignal.any([signal, speculative.signal]);
        // Start one audio probe alongside video. Try other tracks only after
        // a video probe succeeds, and release the speculative request on exit.
        firstAudioProbe = probeFormat(audios[0], audioSignal, stats).catch(() => false);
      }
      if (!(await videoProbe)) continue;
      if (!split) { video = candidate; break; }
      if (audio === undefined) {
        const firstAudioUsable = await firstAudioProbe;
        signal.throwIfAborted();
        audio = firstAudioUsable ? audios[0] : null;
        if (!audio) {
          for (const track of audios.slice(1, 4)) {
            if (await probeFormat(track, signal, stats)) { audio = track; break; }
          }
        }
      }
      if (audio) { video = candidate; break; }
    }
  } finally {
    speculative.abort();
    await Promise.all([firstAudioProbe, pending]);
  }
  signal.throwIfAborted();
  // Only the canvas client understands segmented VOD. The Firefox relay
  // requires byte-addressable files and must never receive a playlist.
  if (!video) {
    const info = { id, title: data.title || 'YouTube', duration: data.duration || 0 };
    const pair = selectVod(extracted, maxHeight, f => allowed(f) &&
      (hasOriginal || !/-\d+$/.test(f.format_id || '')));
    if (pair && hls) {
      const vod = await resolveVod(pair, signal);
      if (vod) return { ...info, ...vod };
    } else if (pair && relayKey) {
      while (watchFallbacks.size >= 8) watchFallbacks.delete(watchFallbacks.keys().next().value);
      watchFallbacks.set(relayKey, { info, pair, expires: Date.now() + 300000 });
    }
  }
  if (!videos.length) throw new Error(maxHeight === 480
    ? 'No compatible 480p or lower H.264 stream was found. Try 720p preferred.'
    : 'No compatible H.264 MP4 stream was found for this video.');
  if (!video) throw new Error('YouTube refused the available streams. Try another video or refresh the extractor.');
  const separate = video.acodec === 'none';
  return { id, title: data.title || 'YouTube', duration: data.duration || 0, streamUrl: register(video),
    audioUrl: separate ? register(audio) : null, audioContainer: separate ? audio.ext : undefined, height: video.height };
}
export async function getSponsors(id, signal) {
  if (!idPattern.test(id)) throw new TypeError('Invalid YouTube video id.');
  const q = new URLSearchParams({ videoID:id, categories:JSON.stringify(categories), actionTypes:JSON.stringify(['skip']) });
  const deadline = AbortSignal.timeout(15_000);
  const response = await fetch(`${sponsorBase}/api/skipSegments?${q}`, {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) return [];
    throw new Error('SponsorBlock is unavailable.');
  }
  const data = await response.json();
  return data.filter(s => s.actionType === 'skip' && Array.isArray(s.segment) && s.segment.length === 2 && s.segment.every(Number.isFinite) && s.segment[0] >= 0 && s.segment[1] > s.segment[0]).map(s => ({segment:s.segment,category:s.category,actionType:'skip'}));
}
function upstreamRequest(url, method, headers, signal) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { method, headers, signal }, resolve);
    request.setTimeout(30000, () => request.destroy(new Error('Media request timed out.')));
    request.on('error', reject); request.end();
  });
}
async function probeFormat(format, signal, stats) {
  if (stats) stats.probes++;
  let url = format.url;
  for (let n = 0; n < 4; n++) {
    signal?.throwIfAborted();
    if (!validStream(url)) return false;
    let response;
    try {
      const timeout = AbortSignal.timeout(6000);
      response = await upstreamRequest(url, 'GET', { ...mediaHeaders(format), range: 'bytes=0-0' },
        signal ? AbortSignal.any([signal, timeout]) : timeout);
    } catch {
      signal?.throwIfAborted();
      return false;
    }
    const status = response.statusCode;
    if (stats && status === 403) stats.denied++;
    const location = response.headers.location;
    response.destroy();
    if ([301,302,303,307,308].includes(status) && location) { url = new URL(location, url).href; continue; }
    return status === 206 && /^bytes 0-0\/\d+$/.test(response.headers['content-range'] || '');
  }
  return false;
}
export async function proxyYouTube(req, res, path) {
  if (!['GET','HEAD'].includes(req.method)) { res.writeHead(405); return res.end(); }
  const match = /^([\w-]{32})(?:_([av])(?:_(0|[1-9]\d{0,3}))?)?$/.exec(path);
  if (!match) { res.writeHead(404); return res.end(); }
  const [, key, track, index] = match;
  const entry = entries.get(key);
  if (!entry || entry.expires < Date.now()) { entries.delete(key); res.writeHead(404); return res.end(); }
  const headers = { 'cache-control':'private, no-store', 'x-content-type-options':'nosniff', 'content-security-policy':"sandbox; default-src 'none'" };
  if (entry.hls && index === undefined) {
    const body = youtubeManifest(key, entry.hls, track);
    res.writeHead(200, { ...headers, 'content-type': 'application/vnd.apple.mpegurl', 'content-length': Buffer.byteLength(body) });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  const source = entry.hls?.[track];
  let url = track ? source?.segments[index]?.url : entry.url;
  if (!url) { res.writeHead(404); return res.end(); }
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  let response;
  for (let n=0;n<4;n++) {
    if (!validStream(url)) throw new Error('Invalid media redirect.');
    const requestHeaders = { ...(source?.headers ?? entry.http_headers) };
    // Each HLS segment is a complete, independent resource.
    if (!source) for (const h of ['range','if-range']) if (req.headers[h]) requestHeaders[h] = req.headers[h];
    response = await upstreamRequest(url, req.method, requestHeaders, controller.signal);
    if (![301,302,303,307,308].includes(response.statusCode)) break;
    const location = response.headers.location;
    response.resume();
    if (!location || n === 3) throw new Error('Media redirect failed.');
    url = new URL(location,url).href;
  }
  if (source && response.statusCode !== 200) {
    response.destroy();
    res.writeHead([401,403,404,410].includes(response.statusCode) ? response.statusCode : 502, headers);
    return res.end();
  }
  for (const h of ['content-type','content-length','content-range','accept-ranges','etag','last-modified']) if (response.headers[h]) headers[h] = response.headers[h];
  res.writeHead(response.statusCode,headers);
  if (req.method === 'HEAD') { response.resume(); return res.end(); }
  // A long movie should not expire mid-play. Only successful media reads
  // extend this opaque handle. Never resurrect an evicted entry.
  const touch = () => {
    if (entries.get(key) !== entry) return;
    entry.expires = Date.now() + idleTtl;
    entries.delete(key);
    entries.set(key, entry);
  };
  if ([401, 403, 404, 410].includes(response.statusCode)) {
    for (const [id, { media }] of recent) {
      if ([media.streamUrl, media.audioUrl].some(path => path && entries.get(path.split('/').at(-1))?.url === entry.url)) {
        recent.delete(id);
      }
    }
  }
  const media = response.statusCode === 200 || response.statusCode === 206;
  if (media) touch();
  await pipeline(response,res);
  if (media) touch();
}
