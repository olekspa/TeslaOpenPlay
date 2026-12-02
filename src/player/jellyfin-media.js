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
