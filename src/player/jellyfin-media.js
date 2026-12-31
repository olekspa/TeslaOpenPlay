// A seek can land on the last few packets in an HLS segment. Jellyfin may
// need to restart its transcoder to serve the next segment. Wait for a
// segment's worth of decoded sound, or the longer public-route reserve.
export async function* bufferJellyfinSeek(buffers, signal, targetSeconds = 4) {
  let pending = [];
  let seconds = 0;
  for await (const packet of buffers) {
    if (signal.aborted) return;
    if (!pending) {
      yield packet;
      continue;
    }
    pending.push(packet);
    seconds += packet.buffer.duration;
    // Limit packet count even if a decoder supplies zero-duration buffers.
    if (seconds >= targetSeconds || pending.length >= 64 * targetSeconds) {
      yield* pending;
      pending = null;
    }
  }
  if (pending && !signal.aborted) yield* pending;
}

export async function fetchJellyfinMedia(input, options) {
  const response = await fetch(input, options);
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error('Jellyfin refused the playback request. Check your sign-in.'), {
      code: 'JELLYFIN_AUTH_REQUIRED',
    });
  }
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error('The Jellyfin playback stream is no longer available.'), {
      code: 'JELLYFIN_MEDIA_GONE',
    });
  }
  return wholeJellyfinFragment(response);
}

// The decoder requests bytes=0- even for small, standalone HLS fragments.
// Seeking between audio at the tail and video near the start then cancels
// and reopens overlapping ranges. Give its sequential reader the same body
// when we have the entire fragment and it fits inside the decoder cache.
export function wholeJellyfinFragment(response, origin = globalThis.location?.origin) {
  if (response.status !== 206 || !response.body || !response.url || response.headers.has('content-encoding')) return response;
  const url = new URL(response.url);
  if (url.origin !== origin || !/^\/jf\/hls\/[\w-]{32}\/[\w-]{24}\.(?:mp4|m4s|ts)$/.test(url.pathname)) return response;
  const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') || '');
  if (!match) return response;
  const size = Number(match[2]);
  if (size > 8 * 1024 * 1024 || size !== Number(match[1]) + 1 ||
      size !== Number(response.headers.get('content-length'))) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-range');
  headers.delete('accept-ranges');
  return new Response(response.body, { headers });
}
