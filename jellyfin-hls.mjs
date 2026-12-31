import { hash } from 'node:crypto';

export const jellyfinHlsRoute = /^\/jf\/hls\/([\w-]{32})\/([\w-]{24}\.(?:m3u8|mp4|m4s|ts))$/;
const mediaResource = /^[\w/-]+\.(?:m3u8|mp4|m4s|ts)$/;
// Jellyfin repeats transcode parameters on each four-second segment. A
// feature-length playlist can exceed 1 MiB before its URLs are shortened.
const playlistLimit = 4 * 1024 * 1024;
const sessionIdPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

export const jellyfinQuality = Object.freeze({
  preferred: Object.freeze({ width: 1280, height: 720, bitrate: 4_000_000 }),
  saver: Object.freeze({ width: 854, height: 480, bitrate: 2_100_000 }),
});

function canonicalId(value) {
  const lower = value.toLowerCase();
  return sessionIdPattern.test(lower) ? lower.replaceAll('-', '') : lower;
}

function hlsUrl(value, base, { root, itemId }) {
  const target = new URL(value, base);
  const route = target.pathname.slice(root.length);
  const itemOffset = 'videos/'.length;
  const separator = route.indexOf('/', itemOffset);
  const pathItem = route.slice(itemOffset, separator);
  const resource = route.slice(separator + 1);
  if (target.origin !== base.origin || target.username || target.password ||
      !target.pathname.startsWith(root) || route.slice(0, itemOffset).toLowerCase() !== 'videos/' || separator < 0 ||
      canonicalId(pathItem) !== itemId || !mediaResource.test(resource)) {
    throw new Error('Jellyfin supplied an unsupported playlist URL.');
  }
  target.hash = '';
  return target;
}

// Editing URL.searchParams serializes the entire query on each mutation.
// Rebuild once per segment, preserving repeated unrelated parameters.
function setQuery(target, values) {
  const params = new URLSearchParams();
  const replaced = new Set(['api_key', 'access_token', ...Object.keys(values).map(key => key.toLowerCase())]);
  for (const [name, value] of target.searchParams) {
    if (!replaced.has(name.toLowerCase())) params.append(name, value);
  }
  for (const [name, value] of Object.entries(values)) params.append(name, value);
  target.search = params.toString();
}

function cappedBitrate(url, key, limit) {
  const requested = [...url.searchParams].find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1];
  const rate = Number(requested);
  return Number.isSafeInteger(rate) && rate > 0 ? Math.min(rate, limit) : limit;
}

function register(play, target) {
  setQuery(target, play.identity);
  const extension = target.pathname.split('.').at(-1);
  const resource = hash('sha256', target.href, 'base64url').slice(0, 24) + '.' + extension;
  if (!play.resources.has(resource) && play.resources.size >= 14500) throw new Error('Jellyfin playlist has too many segments.');
  play.resources.set(resource, target.href);
  return '/jf/hls/' + play.key + '/' + resource;
}

export function createJellyfinHls(base, itemId, key, value, {
  deviceId, playSessionId, audioIndex, quality = jellyfinQuality.preferred, encodeVideo = false,
} = {}) {
  const server = new URL(base.endsWith('/') ? base : base + '/');
  const scope = { root: server.pathname, itemId: canonicalId(itemId) };
  const master = hlsUrl(value, server, scope);
  if (!master.pathname.endsWith('.m3u8')) throw new Error('Jellyfin did not return an HLS playlist.');
  const audioBitrate = cappedBitrate(master, 'AudioBitRate', 192_000);
  setQuery(master, {
    MaxWidth: quality.width,
    MaxHeight: quality.height,
    VideoBitRate: cappedBitrate(master, 'VideoBitRate', quality.bitrate - audioBitrate),
    AudioBitRate: audioBitrate,
    ...(encodeVideo ? { AllowVideoStreamCopy: 'false' } : {}),
    EnableSubtitlesInManifest: 'false',
  });
  const identity = {};
  if (Number.isInteger(audioIndex)) identity.AudioStreamIndex = audioIndex;
  if (deviceId) identity.DeviceId = deviceId;
  if (!sessionIdPattern.test(playSessionId ?? '')) {
    playSessionId = [...master.searchParams].find(([key]) => key.toLowerCase() === 'playsessionid')?.[1];
  }
  if (sessionIdPattern.test(playSessionId ?? '')) identity.PlaySessionId = playSessionId;
  const play = { key, ...scope, identity, playSessionId: identity.PlaySessionId, resources: new Map() };
  return { play, streamUrl: register(play, master) };
}

export async function rewriteJellyfinPlaylist(upstream, playlistUrl, play) {
  const chunks = [];
  let size = 0;
  for await (const chunk of upstream.body) {
    size += chunk.length;
    if (size > playlistLimit) throw new Error('Jellyfin playlist is too large.');
    chunks.push(chunk);
  }
  const playlist = Buffer.concat(chunks).toString('utf8').trim();
  if (!/^#EXTM3U(?:\r?\n|$)/.test(playlist)) throw new Error('Jellyfin returned an invalid playlist.');
  const base = new URL(playlistUrl);
  const proxy = value => register(play, hlsUrl(value, base, play));
  let first = true;
  return playlist.split(/\r?\n/).map(line => {
    const text = line.trim();
    if (!text) return '';
    if (!text.startsWith('#')) {
      const resource = proxy(text);
      if (first && /\.(?:mp4|m4s)$/.test(resource)) {
        (play.firstFragments ??= new Set()).add(resource.split('/').at(-1));
      }
      first = false;
      return resource;
    }
    return text.replace(/\bURI="([^"]+)"/g, (_, value) => 'URI="' + proxy(value) + '"');
  }).join('\n') + '\n';
}

// Some Jellyfin fMP4 transcodes put negative encoder preroll (observed
// -2048 ticks) into an unsigned 64-bit decode time. This schedules the
// entire first audio fragment millions of years ahead. Clamp only small
// wrapped offsets in complete moof/traf/tfdt boxes, never scan sample data.
function correctPreroll(bytes, depth = 0) {
  for (let at = 0; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(at);
    if (size < 8 || at + size > bytes.length) return;
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (depth === 0 && type === 'mdat') return;
    if ((depth === 0 && type === 'moof') || (depth === 1 && type === 'traf')) {
      correctPreroll(bytes.subarray(at + 8, at + size), depth + 1);
    } else if (depth === 2 && type === 'tfdt' && size === 20 && bytes[at + 8] === 1) {
      const time = bytes.readBigInt64BE(at + 12);
      if (time < 0n && time >= -8192n) bytes.writeBigUInt64BE(0n, at + 12);
    }
    at += size;
  }
}

export async function* normalizeJellyfinFragment(source) {
  // Bound buffering to the header of the initial segment. Keep byte
  // counts and HTTP range offsets identical to Jellyfin's response.
  const head = Buffer.allocUnsafe(64 * 1024);
  let used = 0, box = 0, flushed = false;
  for await (const chunk of source) {
    if (flushed) {
      yield chunk;
      continue;
    }
    const take = Math.min(chunk.length, head.length - used);
    head.set(chunk.subarray(0, take), used);
    used += take;
    // Stop collecting bytes as soon as the media payload begins. Advance
    // only through complete top-level boxes, including split headers.
    while (box + 8 <= used) {
      const size = head.readUInt32BE(box);
      if (size < 8 || head.toString('latin1', box + 4, box + 8) === 'mdat') {
        flushed = true;
        break;
      }
      if (box + size > used) break;
      box += size;
    }
    if (flushed || used === head.length) {
      flushed = true;
      const bytes = head.subarray(0, used);
      correctPreroll(bytes);
      yield bytes;
      if (chunk.length > take) yield chunk.subarray(take);
    }
  }
  if (used && !flushed) {
    const bytes = head.subarray(0, used);
    correctPreroll(bytes);
    yield bytes;
  }
}
