const storageKey = 'openplay-listening-v1';
const validId = /^[\w-]{11}$/;

function video(item) {
  if (!item || typeof item.id !== 'string' || !validId.test(item.id) || typeof item.title !== 'string') return null;
  const duration = Number.isFinite(item.duration) && item.duration > 0 ? item.duration : 0;
  return { id: item.id, title: item.title.slice(0, 200), live: item.live === true, duration };
}

export function createListeningList(storage) {
  let saved;
  try { saved = JSON.parse(storage?.getItem(storageKey)); } catch {}
  const items = value => Array.isArray(value) ? value : [];
  const list = {
    history: items(saved?.history).filter(item => video(item) && !item.live && Number.isFinite(item.at) && item.at >= 0)
      .slice(0, 40).map(item => ({ ...video(item), at: item.at })),
    queue: items(saved?.queue).map(video).filter(Boolean).slice(0, 50).map(item => ({ service: 'youtube', item })),
    remember: saved?.remember !== false,
    autoplay: saved?.autoplay !== false,
    persist() {
      try {
        storage?.setItem(storageKey, JSON.stringify({
          history: this.remember ? this.history : [], remember: this.remember, autoplay: this.autoplay,
          queue: this.queue.filter(row => row.service === 'youtube').map(row => row.item),
        }));
      } catch { /* Storage disabled or full. Keep the active session usable. */ }
    },
    record(item, position, completed = false) {
      const clean = video(item);
      if (!this.remember || !clean || clean.live || !Number.isFinite(position) || (!completed && position < 2)) return;
      const at = completed || (clean.duration && position >= clean.duration - 1) ? 0 : Math.floor(position);
      this.history = [{ ...clean, at }, ...this.history.filter(row => row.id !== clean.id)].slice(0, 40);
      this.persist();
    },
    resume(id) { return this.history.find(row => row.id === id)?.at || 0; },
    add(service, item, next) {
      const entry = { service, item: service === 'youtube' ? video(item) : item };
      if (!entry.item) return false;
      const rest = this.queue.filter(row => row.service !== service || row.item.id !== item.id);
      if (rest.length >= 50) return false;
      this.queue = next ? [entry, ...rest] : [...rest, entry];
      this.persist();
      return true;
    },
    remove(row) {
      this.queue = this.queue.filter(entry => entry !== row);
      this.persist();
    },
  };
  return list;
}

// Wait only after a real failed read. An offline hint alone must not stop
// a working LAN stream. Existing audio and capture leases keep running.
export function waitForNetwork(signal, target = globalThis, timeout = 8000) {
  signal.throwIfAborted();
  if (target.navigator?.onLine !== false) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      target.removeEventListener('online', finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    const timer = setTimeout(finish, timeout);
    target.addEventListener('online', finish);
    signal.addEventListener('abort', finish);
    if (target.navigator.onLine !== false || signal.aborted) finish();
  });
}

export async function resilientRead(read, input, init, signal, notify, target = globalThis) {
  signal.throwIfAborted();
  try {
    return await read(input, { ...init, signal });
  } catch (error) {
    if (signal.aborted || error?.name !== 'TypeError' || target.navigator?.onLine !== false) throw error;
    notify(1);
    try {
      await waitForNetwork(signal, target);
      signal.throwIfAborted();
      return await read(input, { ...init, signal });
    } finally { notify(-1); }
  }
}
