// Expose only labels needed to choose a stream. Provider paths and credentials
// stay on the server even when Jellyfin supplies external tracks.
const textCodecs = new Set(['srt', 'subrip', 'ass', 'ssa', 'webvtt', 'vtt', 'mov_text', 'ttml', 'text']);
const aliases = { en: 'eng', uk: 'ukr', ru: 'rus', es: 'spa', de: 'deu', ger: 'deu', fr: 'fra', fre: 'fra',
  it: 'ita', pl: 'pol', ja: 'jpn', ko: 'kor', pt: 'por', zh: 'zho', chi: 'zho', ar: 'ara', hi: 'hin',
  nl: 'nld', dut: 'nld', sv: 'swe', tr: 'tur', cs: 'ces', cze: 'ces' };

export function playbackTracks(source, requested, preference) {
  const audioTracks = [], subtitleTracks = [];
  const seen = new Set();
  let bitmapCount = 0;
  for (const stream of source.MediaStreams || []) {
    const index = stream?.Index;
    if (!Number.isInteger(index) || index < 0 || index > 65535 || seen.has(index)) continue;
    seen.add(index);
    const language = typeof stream.Language === 'string' && /^[a-z]{2,3}$/i.test(stream.Language) ? stream.Language.toLowerCase() : 'und';
    const codec = typeof stream.Codec === 'string' && /^[\w.-]{1,20}$/.test(stream.Codec) ? stream.Codec.toLowerCase() : '';
    const track = { index, language: aliases[language] || language, codec };
    if (stream.Type === 'Audio') {
      const channels = Number.isInteger(stream.Channels) && stream.Channels <= 32 && stream.Channels > 0 ? stream.Channels : undefined;
      audioTracks.push({ ...track, channels, external: stream.IsExternal === true });
    } else if (stream.Type === 'Subtitle') {
      if (stream.IsTextSubtitleStream ?? textCodecs.has(codec)) {
        subtitleTracks.push({ ...track, forced: stream.IsForced === true });
      } else bitmapCount++;
    }
  }
  const defaultIndex = source.DefaultAudioStreamIndex ??
    source.MediaStreams?.find(stream => stream?.Type === 'Audio' && stream.IsDefault)?.Index;
  const selected = requested != null ? audioTracks.find(t => t.index === requested) :
    audioTracks.find(t => t.language === preference) ??
    audioTracks.find(t => t.index === defaultIndex) ?? audioTracks.find(t => !t.external);
  const audioOrdinal = selected && !selected.external ? audioTracks.filter(t => !t.external).indexOf(selected) : undefined;
  return { audioTracks, subtitleTracks, bitmapCount, audioIndex: selected?.index, audioOrdinal };
}

export async function readSubtitles(base, authorization, grant, index, signal) {
  if (!grant.subtitleTracks.some(track => track.index === index) ||
      !/^[\w-]{1,160}$/.test(grant.mediaSourceId || '')) return null;
  const path = '/Videos/' + grant.itemId + '/' + grant.mediaSourceId + '/Subtitles/' + index + '/Stream.vtt';
  const response = await fetch(base + path, {
    headers: { Authorization: authorization }, redirect: 'error',
    signal: AbortSignal.any([signal, grant.controller.signal, AbortSignal.timeout(12_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Subtitle request failed.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error('Subtitle file too large.');
    chunks.push(chunk);
  }
  const vtt = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  if (!/^WEBVTT(?:[ \t\r\n]|$)/.test(vtt) || vtt.includes('\0')) throw new Error('Invalid WebVTT.');
  return vtt;
}

export function validPosition(grant, position) {
  return Number.isFinite(position) && position >= 0 && position <= (grant.duration || 7 * 86400);
}

// A later grant for the same item (seek recovery, audio switch or resume)
// must never be overwritten by a slow stop from the previous grant.
export function reportProgress(base, authorization, session, grant, position, stopped = false) {
  if (grant.stopping || session.revoked) return Promise.resolve(false);
  if (!stopped && grant.reporting) return grant.reporting;
  grant.stopping = stopped;
  grant.lastPosition = position;
  const writes = session.watchWrites ??= new Map();
  const payload = JSON.stringify({
    ItemId: grant.itemId, MediaSourceId: grant.mediaSourceId, PlaySessionId: grant.playSessionId,
    PositionTicks: Math.round(position * 10_000_000), CanSeek: true, IsPaused: false,
    PlayMethod: grant.resources ? 'Transcode' : 'DirectPlay', AudioStreamIndex: grant.audioIndex,
  });
  async function post(suffix) {
    if (session.revoked) return false;
    const response = await fetch(base + '/Sessions/Playing' + suffix, {
      method: 'POST', headers: { Authorization: authorization, 'content-type': 'application/json' },
      // Remote libraries can resolve metadata again when playback starts or
      // stops. These writes are serialized per title, off the playback path.
      body: payload, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    return response.ok;
  }
  const pending = (writes.get(grant.itemId) ?? Promise.resolve()).then(async () => {
    if (!grant.reported) {
      grant.reported = await post('');
      if (!grant.reported || !stopped) return grant.reported;
    }
    return post(stopped ? '/Stopped' : '/Progress');
  }).catch(() => false).finally(() => {
    if (writes.get(grant.itemId) === pending) writes.delete(grant.itemId);
    if (grant.reporting === pending) grant.reporting = undefined;
  });
  writes.set(grant.itemId, pending);
  grant.reporting = pending;
  return pending;
}
