// Runs in the disposable test tab, with no signed-in browser or capture
// service. Serve the same synthetic clip as VOD or a growing live playlist.
export function installYouTubeFixture(capture, split, handoff) {
  const nativeFetch = window.fetch;
  let audioUrl;
  if (split) {
    audioUrl = '/assets/openplay-split-test.wav';
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(...args) {
        super(...args);
        window.nativeAudio = this;
        this.addEventListener('timeupdate', event => {
          if (window.holdVideo) event.stopImmediatePropagation();
        });
      }
    };
    const Decoder = window.VideoDecoder;
    window.decoders = 0;
    window.VideoDecoder = class extends Decoder {
      constructor(init) { super(init); window.decoders++; }
    };
  }
  window.openings = 0;
  window.stops = [];
  let started, playlist, owner;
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
      if (capture && !(handoff && new URL(input.url ?? input, location.href).searchParams.get('recovery') === '1')) {
        throw new Error('Unexpected direct fallback');
      }
      window.openings++;
      return Response.json({ streamUrl: '/assets/openplay-check-720.m3u8', audioUrl, hls: handoff, duration: 60, height: 720 });
    }
    if (path === '/capture/control') {
      const body = JSON.parse(options.body);
      if (body.action === 'open') owner = body.lease;
      if (!/^[0-9a-f]{32}$/.test(owner) || body.lease !== owner || 'title' in body) throw new Error('Invalid capture owner');
      return Response.json({ sourcePlaying: true, positionConfirmed: true });
    }
    if (path === '/capture/start') {
      if (!owner || JSON.parse(options.body).lease !== owner) throw new Error('Stale capture start');
      window.openings++;
      started = performance.now();
      return Response.json({ lease: owner, tag: 'fixture' });
    }
    if (path === '/capture/status') {
      const elapsed = (performance.now() - started) / 1000;
      // Match the actual live edge advertised below, including the four
      // segments present before the client starts decoding.
      const edge = 2 * (4 + Math.floor(elapsed / 2));
      return Response.json({ state: 'ready', tag: 'fixture', reloads: handoff && elapsed > 15 ? 1 : 0,
        sourceSeconds: edge, captureSeconds: edge });
    }
    if (path === '/capture/stop') {
      if (!owner || JSON.parse(options.body).lease !== owner) throw new Error('Stale capture stop');
      window.stops.push('local-test');
      owner = undefined;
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
    if (handoff && path === '/assets/openplay-check-720.m3u8' && !window.delayStarted) {
      // A real recovery took 4.45 s to open the replacement. Make the
      // first read longer than the queued tail and require live playback.
      window.delayStarted = performance.now();
      const frames = window.copies;
      await new Promise(resolve => setTimeout(resolve, 3300));
      window.playedDuringOpen = Boolean(owner) && window.copies > frames + 10 && !window.tailEnd;
    }
    if (path.startsWith('/assets/openplay-check-')) return nativeFetch(input, options);
    throw new Error('Unexpected media URL in the background fixture');
  };
}

// Give the native element a seekable, same-origin test tone without changing
// the server's media policy or shipping another asset in the application.
export function splitAudioFixture() {
  const samples = 8000 * 60;
  const bytes = Buffer.alloc(44 + samples);
  bytes.write('RIFF', 0);
  bytes.write('WAVEfmt ', 8);
  bytes.write('data', 36);
  for (const [offset, value] of [[4, samples + 36], [16, 16], [24, 8000], [28, 8000], [40, samples]]) {
    bytes.writeUInt32LE(value, offset);
  }
  for (const offset of [20, 22, 32]) bytes.writeUInt16LE(1, offset);
  bytes.writeUInt16LE(8, 34);
  for (let i = 0; i < samples; i++) bytes[i + 44] = 128 + 16 * Math.sin(i * Math.PI / 10);
  return bytes;
}
