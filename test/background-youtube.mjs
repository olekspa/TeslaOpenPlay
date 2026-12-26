// Runs in the disposable test tab, with no signed-in browser or capture
// service. Serve the same synthetic clip as VOD or a growing live playlist.
export function installYouTubeFixture(capture) {
  const nativeFetch = window.fetch;
  window.openings = 0;
  window.stops = [];
  let started, playlist;
  window.fetch = async (input, options) => {
    const path = new URL(input.url ?? input, location.href).pathname;
    if (path === '/api/capabilities') return Response.json({
      playbackCheck: true, localCapture: capture, signedInYoutube: true,
    });
    if (path.startsWith('/api/jellyfin/')) return Response.json({}, { status: 401 });
    if (path === '/api/youtube/library') return Response.json({
      signedIn: true, items: [{ id: 'abcdefghijk', title: 'Hidden tab', duration: 60 }],
    });
    if (path.startsWith('/api/youtube/streams/')) {
      if (capture) throw new Error('Unexpected direct fallback');
      window.openings++;
      return Response.json({ streamUrl: '/assets/openplay-check-720.m3u8', duration: 60, height: 720 });
    }
    if (path === '/capture/control') return Response.json({ sourcePlaying: true, positionConfirmed: true });
    if (path === '/capture/start') {
      window.openings++;
      started = performance.now();
      return Response.json({ lease: 'local-test', tag: 'fixture' });
    }
    if (path === '/capture/status') return Response.json({ state: 'ready', tag: 'fixture' });
    if (path === '/capture/stop') {
      window.stops.push(JSON.parse(options.body).lease);
      return Response.json({ sourcePaused: true });
    }
    if (path === '/capture/index.m3u8') {
      playlist ??= (await (await nativeFetch('/assets/openplay-check-720.m3u8')).text())
        .replace('#EXT-X-PLAYLIST-TYPE:VOD', '').replace('#EXT-X-ENDLIST', '')
        .replaceAll('openplay-check-720-', location.origin + '/assets/openplay-check-720-')
        .split('#EXTINF:');
      const count = 4 + Math.floor((performance.now() - started) / 2000);
      const manifest = playlist.slice(0, count + 1).join('#EXTINF:');
      return new Response(manifest, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    }
    if (path.startsWith('/capture/') || path.startsWith('/api/')) return Response.json({}, { status: 404 });
    if (path.startsWith('/assets/openplay-check-')) return nativeFetch(input, options);
    throw new Error('Unexpected media URL in the background fixture');
  };
}
