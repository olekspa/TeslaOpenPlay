import { createHash } from 'node:crypto';

export const jellyfinHlsRoute = /^\/jf\/hls\/([\w-]{32})\/([\w-]{24}\.(?:m3u8|mp4|m4s|ts))$/;
const mediaResource = /^[\w/-]+\.(?:m3u8|mp4|m4s|ts)$/;
const playlistLimit = 1024 * 1024;

function hlsUrl(value, base, prefix) {
  const target = new URL(value, base);
  const resource = target.pathname.slice(prefix.length);
  if (target.origin !== base.origin || target.username || target.password ||
      !target.pathname.startsWith(prefix) || !mediaResource.test(resource)) {
    throw new Error('Jellyfin supplied an unsupported playlist URL.');
  }
  for (const name of [...target.searchParams.keys()]) {
    if (/^(?:api_key|access_token)$/i.test(name)) target.searchParams.delete(name);
  }
  target.hash = '';
  return target;
}

function register(play, target) {
  const extension = target.pathname.split('.').at(-1);
  const resource = createHash('sha256').update(target.href).digest('base64url').slice(0, 24) + '.' + extension;
  if (!play.resources.has(resource) && play.resources.size >= 14500) throw new Error('Jellyfin playlist has too many segments.');
  play.resources.set(resource, target.href);
  return '/jf/hls/' + play.key + '/' + resource;
}

export function createJellyfinHls(base, itemId, key, value) {
  const server = new URL(base + '/');
  const prefix = new URL('Videos/' + itemId + '/', server).pathname;
  const master = hlsUrl(value, server, prefix);
  if (!master.pathname.endsWith('.m3u8')) throw new Error('Jellyfin did not return an HLS playlist.');
  const limits = { MaxWidth: '1280', MaxHeight: '720', EnableSubtitlesInManifest: 'false' };
  for (const name of [...master.searchParams.keys()]) {
    if (Object.keys(limits).some(limit => limit.toLowerCase() === name.toLowerCase())) master.searchParams.delete(name);
  }
  for (const [name, value] of Object.entries(limits)) master.searchParams.set(name, value);
  const play = { key, prefix, resources: new Map() };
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
  const proxy = value => register(play, hlsUrl(value, base, play.prefix));
  return playlist.split(/\r?\n/).map(line => {
    const text = line.trim();
    if (!text) return '';
    if (!text.startsWith('#')) return proxy(text);
    return text.replace(/\bURI="([^"]+)"/g, (_, value) => 'URI="' + proxy(value) + '"');
  }).join('\n') + '\n';
}
