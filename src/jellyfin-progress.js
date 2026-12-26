// Progress is deliberately per Jellyfin account. Nothing is written for
// discovery, preloads, failed selections or an account without consent.
export function createWatchSync({ storage, post, refresh, updateCards }) {
  const toggle = document.querySelector('#jf-sync');
  const note = document.querySelector('#sync-note');
  let userId, current;
  const key = () => 'openplay-jf-progress-' + userId;
  const enabled = () => Boolean(userId && toggle.checked);
  function status(synced) {
    note.textContent = !userId ? 'Sign in to choose cross-device resume.' :
      !toggle.checked ? 'Off for this account. Continue watching still reads Jellyfin.' :
      synced === false ? 'Jellyfin did not confirm progress. Playback can continue.' :
      'On for this account. Jellyfin decides when a title counts as watched.';
  }
  toggle.onchange = () => {
    try { storage?.setItem(key(), toggle.checked ? 'on' : 'off'); } catch {}
    status();
    refresh();
    if (enabled() && current?.started) send(true);
  };
  function payload() {
    if (!enabled() || !current?.started || current.userId !== userId) return;
    return { position: Math.min(current.duration || Infinity, Math.max(0, current.position)), userId };
  }
  function send(force = false) {
    const data = payload();
    if (!data || current.pending || (!force && performance.now() - current.sent < 10_000)) return;
    const active = current;
    active.sent = performance.now();
    active.pending = true;
    post('progress', { grant: active.grant, ...data }, { keepalive: true, signal: AbortSignal.timeout(18_000) })
      .then(result => { if (current === active) status(result.synced); })
      .catch(() => { if (current === active) status(false); })
      .finally(() => { active.pending = false; });
  }
  return {
    get query() { return enabled() ? '&progress=1' : ''; },
    account(user) {
      userId = typeof user?.id === 'string' ? user.id : undefined;
      toggle.disabled = !userId;
      toggle.checked = false;
      try { toggle.checked = Boolean(userId && storage?.getItem(key()) === 'on'); } catch {}
      status();
    },
    attach(grant, item, duration) {
      current = { grant, item, duration, userId, sent: -Infinity };
    },
    frame(position, duration) {
      if (!current) return;
      current.started = true;
      current.duration = duration;
      current.position = position;
      send();
    },
    tick(position, force = false) {
      if (!current?.started) return;
      current.position = position;
      send(force);
    },
    release(ended) {
      if (ended && current?.duration) current.position = current.duration;
      const data = payload();
      if (data) updateCards(current.item, data.position, current.duration);
      current = undefined;
      return data;
    },
    confirm(data, result) {
      if (data && data.userId === userId && result?.synced === false) status(false);
    },
  };
}
