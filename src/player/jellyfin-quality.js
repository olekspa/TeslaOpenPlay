// The hint is deliberately short lived and scoped to this tab. Network
// Information is optional and can describe the wrong link on a LAN.
const weakKey = 'openplay-jellyfin-weak-until';
export function initialSaver(quality, inherited, connection, now = Date.now()) {
  if (quality !== 'auto') return (quality === 'inherit' ? inherited : quality) === '480p30';
  let until;
  try { until = Number(sessionStorage.getItem(weakKey)); } catch {}
  return Boolean((until > now && until <= now + 120_000) || connection?.saveData ||
    ['slow-2g', '2g', '3g'].includes(connection?.effectiveType) ||
    (connection?.downlink > 0 && connection.downlink < 4));
}

export function rememberWeakConnection() {
  try { sessionStorage.setItem(weakKey, String(Date.now() + 120_000)); } catch {}
}

export function segmentDurations(playlist, base, durations = new Map()) {
  let seconds;
  for (const line of playlist.split(/\r?\n/)) {
    const text = line.trim();
    if (text.startsWith('#EXTINF:')) seconds = Number(text.slice(8).split(',')[0]);
    if (!text || text.startsWith('#')) continue;
    if (seconds > 0 && seconds <= 60 && durations.size < 14500) {
      const url = new URL(text, base);
      if (url.origin === new URL(base).origin) durations.set(url.href, seconds * 1000);
    }
    seconds = undefined;
  }
  return durations;
}

export class DeliveryWindow {
  slow = 0;
  slowSource = 0;
  record(duration, transfer, upstreamMs) {
    if (!duration || !Number.isFinite(transfer)) return;
    this.slow = transfer > duration * 0.95 ? this.slow + 1 : 0;
    // A segment taking longer to prepare than its own duration leaves no
    // margin for delivery. Don't infer this from network latency alone.
    this.slowSource = upstreamMs > duration && upstreamMs >= transfer * 0.75 ? this.slowSource + 1 : 0;
  }
  shouldReduce(audioAhead, hidden, remaining) {
    return !hidden && remaining > 5 && this.slow >= 2 && audioAhead != null && audioAhead < 1150;
  }
  action(audioAhead, hidden, remaining, canReduce, canSwitch) {
    if (!this.shouldReduce(audioAhead, hidden, remaining)) return;
    if (this.slowSource >= 2) {
      if (canSwitch) return 'lighter';
      if (!canReduce) return 'limit';
    }
    if (canReduce) return 'saver';
  }
}

// Observe completed downloads, not just the wait for response headers.
// Only the bounded local manifest is cloned. Segment bodies are never copied.
export function monitorDelivery(fetchMedia, signal) {
  if (typeof PerformanceObserver !== 'function' || !PerformanceObserver.supportedEntryTypes?.includes('resource')) return;
  const durations = new Map();
  const requests = new Set();
  const delivery = new DeliveryWindow();
  const reset = () => { requests.clear(); delivery.slow = delivery.slowSource = 0; };
  document.addEventListener('visibilitychange', reset, { signal });
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (!requests.delete(entry.name) || document.hidden || !entry.transferSize ||
          (entry.responseStatus && entry.responseStatus !== 200 && entry.responseStatus !== 206)) continue;
      const upstream = entry.serverTiming?.find(t => t.name === 'jellyfin');
      delivery.record(durations.get(entry.name), entry.duration, upstream?.duration);
    }
  });
  observer.observe({ type: 'resource' });
  signal.addEventListener('abort', () => {
    observer.disconnect();
    reset();
    durations.clear();
  }, { once: true });
  return {
    delivery,
    async fetch(input, init) {
      const url = new URL(input.url ?? input, location.href);
      if (!document.hidden && durations.has(url.href)) requests.add(url.href);
      const response = await fetchMedia(input, init);
      if (response.ok && url.pathname.endsWith('.m3u8') && url.origin === location.origin) {
        try {
          const playlist = await response.clone().text();
          if (!signal.aborted) segmentDurations(playlist, url.href, durations);
        } catch { /* Optional measurements cannot fail a media read. */ }
      }
      return response;
    },
  };
}
