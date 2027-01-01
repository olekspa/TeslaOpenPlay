// Only accept simple on-demand media playlists from the extractor's CDN.
// Rebuild every manifest locally. The browser never receives an upstream
// URL, an arbitrary tag or an instruction to load another resource.
export function validStream(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      (url.hostname === 'googlevideo.com' || url.hostname.endsWith('.googlevideo.com'));
  } catch {
    return false;
  }
}

export function parseYouTubeVod(text) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.shift() !== '#EXTM3U' || lines.pop() !== '#EXT-X-ENDLIST') throw new Error('Expected a complete VOD playlist.');
  const segments = [];
  let duration;
  for (const line of lines) {
    if (!line || /^#EXT-X-(?:VERSION:\d+|TARGETDURATION:\d+|PLAYLIST-TYPE:VOD|MEDIA-SEQUENCE:0)$/.test(line)) continue;
    const match = /^#EXTINF:(\d+(?:\.\d+)?),/.exec(line);
    if (match && duration === undefined && Number(match[1]) > 0 && Number(match[1]) <= 60) {
      duration = Number(match[1]);
    } else if (duration !== undefined && segments.length < 4096 && validStream(line)) {
      segments.push({ url: line, duration });
      duration = undefined;
    } else {
      throw new Error('Unsupported YouTube playlist entry.');
    }
  }
  if (!segments.length || duration !== undefined) throw new Error('Incomplete YouTube playlist.');
  return segments;
}

export function youtubeManifest(key, grant, track) {
  if (!track) return [
    '#EXTM3U', '#EXT-X-VERSION:3',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="main",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="' + key + '_a"',
    '#EXT-X-STREAM-INF:BANDWIDTH=' + grant.bandwidth + ',AUDIO="main"',
    key + '_v', '',
  ].join('\n');

  const { segments } = grant[track];
  const max = Math.ceil(Math.max(...segments.map(segment => segment.duration)));
  return [
    '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-TARGETDURATION:' + max,
    ...segments.flatMap(({ duration }, i) => ['#EXTINF:' + duration + ',', key + '_' + track + '_' + i]),
    '#EXT-X-ENDLIST', '',
  ].join('\n');
}
