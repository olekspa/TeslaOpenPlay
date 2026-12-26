const entities = { amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f', quot: '"', apos: "'" };

function seconds(stamp) {
  if (!/^(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}$/.test(stamp)) return NaN;
  return stamp.split(':').reduce((value, part) => value * 60 + Number(part), 0);
}

// Jellyfin provides complete WebVTT files. Render plain text only, without
// applying embedded tags, styles, regions or placement to the app shell.
export function parseCaptions(vtt) {
  const cues = [];
  for (const block of vtt.replaceAll('\r', '').split(/\n[ \t]*\n+/).slice(1)) {
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block)) continue;
    const lines = block.trim().split('\n');
    const index = lines[0].includes('-->') ? 0 : 1;
    const timing = lines[index]?.match(/^(\S+)\s+-->\s+(\S+)/);
    if (!timing) continue;
    const start = seconds(timing[1]);
    const end = seconds(timing[2]);
    if (!(end > start) || !Number.isFinite(end)) continue;
    const text = lines.slice(index + 1).join('\n').slice(0, 4096)
      .replace(/<[^<>\n]*>/g, '').replace(/&(\w+);/g, (match, key) => Object.hasOwn(entities, key) ? entities[key] : match).trim();
    if (text) cues.push({ start, end, text });
  }
  cues.sort((a, b) => a.start - b.start);
  let latestEnd = 0;
  for (const cue of cues) cue.latestEnd = latestEnd = Math.max(latestEnd, cue.end);
  return cues;
}

export function captionAt(cues, time) {
  let lo = 0, hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= time) lo = mid + 1;
    else hi = mid;
  }
  const lines = [];
  for (let i = lo - 1; i >= 0 && cues[i].latestEnd > time && lines.length < 6; i--) {
    if (cues[i].end > time) lines.push(cues[i].text);
  }
  return lines.reverse().join('\n');
}
