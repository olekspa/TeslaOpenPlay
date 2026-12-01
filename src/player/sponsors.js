/** Normalize SponsorBlock entries without trusting remote timestamps. */
export function normalizeSegments(segments, duration = Infinity) {
  if (!Array.isArray(segments)) return [];
  const valid = segments.flatMap(item => {
    const [start, end] = Array.isArray(item?.segment) ? item.segment : [];
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || start >= duration) return [];
    return [{ segment: [start, Math.min(end, duration)], category: item.category || 'sponsor' }];
  }).sort((a, b) => a.segment[0] - b.segment[0]);
  const merged = [];
  for (const item of valid) {
    const prior = merged.at(-1);
    if (prior && item.segment[0] <= prior.segment[1]) prior.segment[1] = Math.max(prior.segment[1], item.segment[1]);
    else merged.push(item);
  }
  return merged;
}
export function segmentAt(segments, position) {
  return segments.find(item => position >= item.segment[0] && position < item.segment[1]);
}
