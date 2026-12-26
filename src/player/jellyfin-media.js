// A seek can land on the last few packets in an HLS segment. Jellyfin may
// need to restart its transcoder to serve the next segment. Wait for a
// segment's worth of decoded sound before starting the playback clock.
export async function* bufferJellyfinSeek(buffers, signal) {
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
    if (seconds >= 4 || pending.length >= 256) {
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
  return response;
}
