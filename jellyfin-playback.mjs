import { createHmac, randomBytes } from 'node:crypto';

// Expose only labels needed to choose a stream. Provider paths and credentials
// stay on the server even when Jellyfin supplies external tracks.
const textCodecs = new Set(['srt', 'subrip', 'ass', 'ssa', 'webvtt', 'vtt', 'mov_text', 'ttml', 'text']);
const aliases = { en: 'eng', uk: 'ukr', ru: 'rus', es: 'spa', de: 'deu', ger: 'deu', fr: 'fra', fre: 'fra',
  it: 'ita', pl: 'pol', ja: 'jpn', ko: 'kor', pt: 'por', zh: 'zho', chi: 'zho', ar: 'ara', hi: 'hin',
  nl: 'nld', dut: 'nld', sv: 'swe', tr: 'tur', cs: 'ces', cze: 'ces' };

export function audioLanguage(value) {
  const code = typeof value === 'string' && /^([a-z]{2,3})(?:[-_][a-z0-9]{2,8})*$/i.exec(value.trim());
  if (!code) return 'und';
  const language = code[1].toLowerCase();
  return aliases[language] || language;
}

export function playbackTracks(source, requested, preference) {
  const audioTracks = [], subtitleTracks = [];
  const seen = new Set();
  let bitmapCount = 0;
  for (const stream of source.MediaStreams || []) {
    const index = stream?.Index;
    if (!Number.isInteger(index) || index < 0 || index > 65535 || seen.has(index)) continue;
    seen.add(index);
    const language = audioLanguage(stream.Language);
    const codec = typeof stream.Codec === 'string' && /^[\w.-]{1,20}$/.test(stream.Codec) ? stream.Codec.toLowerCase() : '';
    const track = { index, language, codec };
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

// A provider can reorder versions or replace the file occupying a slot.
// Bind the opaque reference to this sign-in and title, never to a list index.
function versionKey(session, itemId, source) {
  const identity = source.Id || source.Path;
  if (typeof identity !== 'string') return undefined;
  const secret = session.versionSecret ??= randomBytes(32);
  return createHmac('sha256', secret).update(JSON.stringify([canonicalId(itemId), identity]))
    .digest('base64url').slice(0, 24);
}

function lighterThan(candidate, original) {
  const height = s => s.MediaStreams?.find(t => t?.Type === 'Video')?.Height;
  const lower = (a, b) => a > 0 && b > 0 && a < b;
  const a = height(candidate), b = height(original);
  if (candidate.RunTimeTicks && original.RunTimeTicks &&
      Math.abs(candidate.RunTimeTicks / original.RunTimeTicks - 1) > 0.05) return false;
  if (lower(b, a) || lower(original.Bitrate, candidate.Bitrate)) return false;
  return lower(a, b) || lower(candidate.Bitrate, original.Bitrate);
}

export function hasLighterSource(candidates, current) {
  const selected = current.tracks.audioTracks.find(t => t.index === current.tracks.audioIndex)?.language;
  return Boolean(current.key && candidates.some(c => c.key && c.key !== current.key &&
    (!selected || c.tracks.audioTracks.some(t => t.language === selected)) && lighterThan(c.source, current.source)));
}

export function playbackSources(sources, { session, itemId, first, version, exclude, lighter, requested, language, canUse }) {
  const candidates = [];
  let original;
  for (const [index, source] of sources.entries()) {
    if (!source || (!version && index < first)) continue;
    const key = versionKey(session, itemId, source);
    if (exclude && key === exclude) continue;
    const pinned = Boolean(version && key === version);
    if (pinned) original = source;
    if (!canUse(source)) continue;
    // A numeric stream index is meaningful only on the same file and in the
    // same language. Older clients can still explicitly request an index.
    const indexValid = !version || pinned;
    let tracks = playbackTracks(source, indexValid ? requested : undefined, language);
    if (version && !language && tracks.audioIndex == null) tracks = playbackTracks(source);
    if (requested != null && language && !tracks.audioTracks.some(t =>
      t.index === tracks.audioIndex && t.language === language)) {
      tracks = playbackTracks(source, undefined, language);
    }
    const matches = Boolean(language && tracks.audioTracks.some(t =>
      t.index === tracks.audioIndex && t.language === language));
    candidates.push({ source, index, key, pinned, tracks, matches });
  }
  if (lighter) {
    if (!original) return [];
    return candidates.filter(c => c.key && !c.pinned && (!language || c.matches) &&
      lighterThan(c.source, original));
  }
  // Stable sorting retains provider order for equivalent versions. Prefer
  // the previous file within each language group.
  return candidates.sort((a, b) => Number(b.matches) - Number(a.matches) || Number(b.pinned) - Number(a.pinned));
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

const canonicalId = id => id.replaceAll('-', '').toLowerCase();
const watchWrites = new Map();

// A later grant for the same item (seek recovery, audio switch or resume)
// must never be overwritten by a slow stop from the previous grant.
export function reportProgress(base, authorization, session, grant, position, stopped = false) {
  if (grant.stopping || session.revoked) return Promise.resolve(false);
  if (!stopped && grant.reporting) return grant.reporting;
  grant.stopping = stopped;
  grant.lastPosition = position;
  const key = JSON.stringify([base, session.userId, canonicalId(grant.itemId)]);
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
  const pending = (watchWrites.get(key) ?? Promise.resolve()).then(async () => {
    if (!grant.reported) {
      grant.reported = await post('');
      if (!grant.reported || !stopped) return grant.reported;
    }
    return post(stopped ? '/Stopped' : '/Progress');
  }).catch(() => false).finally(() => {
    if (watchWrites.get(key) === pending) watchWrites.delete(key);
    if (grant.reporting === pending) grant.reporting = undefined;
  });
  watchWrites.set(key, pending);
  grant.reporting = pending;
  return pending;
}
