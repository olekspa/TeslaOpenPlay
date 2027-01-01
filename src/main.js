import { createWatchSync } from './jellyfin-progress.js';
import { createTrackControls } from './jellyfin-tracks.js';
import { initialSaver, rememberWeakConnection, monitorDelivery } from './player/jellyfin-quality.js';
import { alternateVersion, selectionQuery, selectedVersion } from './player/jellyfin-selection.js';
import { shell } from './shell.js';
import './style.css';
import './interface.css';
import { CanvasPlayer } from './player/canvas-player.js';
import { requireBrowserPlayback } from './player/browser-support.js';
import { createListeningList } from './player/continuity.js';
import { YouTubePlayback, captureError, viewerPosition } from './player/youtube-playback.js';
import { fetchJellyfinMedia } from './player/jellyfin-media.js';
const $ = s => document.querySelector(s);
const pendingArtwork = new Map();
const nearbyArtwork = new Set();
const activeArtwork = new Set();
let artworkPaused = document.hidden;
const artworkObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  if (artworkPaused) return;
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting && pendingArtwork.has(target)) nearbyArtwork.add(target);
    else nearbyArtwork.delete(target);
  }
  loadVisibleArtwork();
}, { rootMargin: '120px 0px' }) : null;

function loadVisibleArtwork() {
  if (artworkPaused) return;
  for (const image of nearbyArtwork) {
    if (activeArtwork.size >= 4) break;
    nearbyArtwork.delete(image);
    if (!image.isConnected || image.closest('[hidden], [inert]')) continue;
    const load = pendingArtwork.get(image);
    pendingArtwork.delete(image);
    artworkObserver.unobserve(image);
    activeArtwork.add(image);
    const finished = () => {
      image.removeEventListener('load', finished);
      image.removeEventListener('error', finished);
      if (activeArtwork.delete(image)) loadVisibleArtwork();
    };
    image.addEventListener('load', finished);
    image.addEventListener('error', finished);
    load();
  }
}

function loadNearbyArtwork(image, load) {
  image.alt = '';
  image.addEventListener('load', () => image.classList.add('loaded'), { once: true });
  image.decoding = 'async';
  image.fetchPriority = 'low';
  if (!artworkObserver) image.loading = 'lazy';
  if (!artworkObserver && !artworkPaused) {
    load();
    return;
  }
  pendingArtwork.set(image, load);
  if (!artworkPaused) artworkObserver.observe(image);
}

function syncArtworkActivity(hidden = document.hidden) {
  const paused = hidden || document.body.classList.contains('theater-open');
  if (artworkPaused === paused) return;
  artworkPaused = paused;
  if (paused) {
    artworkObserver?.disconnect();
    nearbyArtwork.clear();
    return;
  }
  for (const [image, load] of pendingArtwork) {
    if (!image.isConnected) pendingArtwork.delete(image);
    else if (artworkObserver) artworkObserver.observe(image);
    else {
      pendingArtwork.delete(image);
      load();
    }
  }
}

function replaceArtworkCards(container, ...children) {
  for (const image of container.querySelectorAll('img')) {
    nearbyArtwork.delete(image);
    if (pendingArtwork.delete(image)) artworkObserver?.unobserve(image);
    if (activeArtwork.delete(image)) {
      image.removeAttribute('srcset');
      image.removeAttribute('src');
    }
  }
  container.replaceChildren(...children);
  loadVisibleArtwork();
}
$('#app').innerHTML = shell;
const settings = $('#settings');
const queuePanel = $('#play-queue');
const trackPanel = $('#track-panel');
const historyPanel = $('#local-history');
const feeds = $('#yt-account');
const moreFeeds = $('#more-feeds');
function updateFeeds() {
  moreFeeds.hidden = feeds.hidden || feeds.scrollWidth <= feeds.clientWidth + 1;
  if (moreFeeds.hidden) return;
  const end = feeds.scrollLeft + feeds.clientWidth >= feeds.scrollWidth - 2;
  moreFeeds.textContent = end ? '‹' : '›';
  moreFeeds.setAttribute('aria-label', end ? 'First YouTube feeds' : 'More YouTube feeds');
}
moreFeeds.onclick = () => {
  const end = feeds.scrollLeft + feeds.clientWidth >= feeds.scrollWidth - 2;
  feeds.scrollLeft = end ? 0 : feeds.scrollLeft + Math.max(100, feeds.clientWidth - 40);
};
feeds.addEventListener('scroll', updateFeeds, { passive: true });
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateFeeds).observe(feeds);
$('#settings-open').onclick = () => {
  queuePanel.open = historyPanel.open = false;
  settings.showModal();
};
for (const dialog of [settings, trackPanel]) {
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
}
document.addEventListener('pointerdown', event => {
  for (const panel of [queuePanel, historyPanel]) {
    if (panel.open && !panel.contains(event.target)) panel.open = false;
  }
});
function updateSearch() {
  $('#jf-search').hidden = $('#jellyfin').hidden || $('#library').hidden;
  $('#yt-search').hidden = $('#youtube').hidden;
}
let captureAvailable = false;
$('.welcome').onclick = () => $('#yt-search input').focus();
let signedInYoutube = false;
let libraryRequest;
let libraryView;
let resumeLibrary;
const sourceScroll = { youtube: 0, jellyfin: 0 };
let signedInFeedQueue = Promise.resolve();
const youtubeFeeds = new Map();
let playbackState = 'ready';
let playbackRequest = 0;
let storage;
try { storage = window.localStorage; } catch {}
const listening = createListeningList(storage);
let savedAt = -Infinity;
let queueNoticeTimer, pendingQueue;
let nextEpisodeCheck;
let jellyfinLookup;
let jellyfinWaitTimer;
let jellyfinGrant;
let jellyfinRelease;
const unreleasedJellyfinGrants = new Map();
let jellyfinItem;
let jellyfinResume;
let jellyfinAuthRevision = 0;
let jellyfinAuthCheck;
const theaterPanel = $('.player-panel');
let toolbarTimer;
let theaterReturnFocus;
const seekControl = $('#seek');
const timeLabel = $('#time');
const jumpControls = [$('#skip-back'), $('#skip-forward')];
const resolutionLabel = $('#playback-resolution');
const lowerQualityButton = document.createElement('button');
lowerQualityButton.type = 'button';
lowerQualityButton.className = 'stop quality-action';
lowerQualityButton.textContent = 'Switch to 480p';
lowerQualityButton.hidden = true;
$('#theater').before(lowerQualityButton);
const screenEmpty = $('#screen-empty');
const diagnosticsPanel = $('#playback-diagnostics');
const diagnosticFields = Object.fromEntries([...diagnosticsPanel.querySelectorAll('[data-metric]')]
  .map(field => [field.dataset.metric, field]));
let diagnosticsTimer;
let scrubbing = false;
let pendingJump;
let lastVideoTap;
const videoScreen = $('.screen');
const qualitySelect = $('#playback-quality');
const jellyfinQuality = $('#jf-quality');
const persistSelect = select => {
  const key = 'openplay-' + select.id;
  try {
    const value = storage?.getItem(key);
    if ([...select.options].some(option => option.value === value)) select.value = value;
  } catch {}
  select.addEventListener('change', () => {
    try { storage?.setItem(key, select.value); } catch {}
  });
};
persistSelect(jellyfinQuality);
const backgroundPlayback = $('#background-playback');
const backgroundKey = 'openplay-background-playback';
try { backgroundPlayback.checked = localStorage.getItem(backgroundKey) !== 'off'; } catch {}
backgroundPlayback.addEventListener('change', () => {
  try { localStorage.setItem(backgroundKey, backgroundPlayback.checked ? 'on' : 'off'); } catch {}
});
const qualityKey = 'openplay-playback-quality';
try {
  const preference = localStorage.getItem(qualityKey);
  if (['auto', 'audio', '480p30', '720p15', '720p30'].includes(preference)) qualitySelect.value = preference;
} catch {}
qualitySelect.addEventListener('change', () => {
  try { localStorage.setItem(qualityKey, qualitySelect.value); } catch {}
});
const message = text => {
  $('#message').textContent = text || '';
  if (text) showTheaterToolbar();
};

async function api(url, options) {
  const authRevision = jellyfinAuthRevision;
  const res = await fetch(url, options);
  const data = await res.json().catch(() => null);
  if (res.status === 401 && authRevision === jellyfinAuthRevision &&
      /^\/api\/jellyfin\/(?:catalogue|search|playback)(?:[/?]|$)/.test(url)) {
    void checkJellyfinSession();
  }
  if (!res.ok) throw Object.assign(new Error(data?.error || `Request failed (HTTP ${res.status}).`), { status: res.status });
  if (!data) throw new Error('The server returned an invalid response.');
  return data;
}

const tracks = createTrackControls({
  post: jellyfinPost, persistSelect, position: () => player.position,
  changeAudio(choices) {
    if (jellyfinItem && jellyfinGrant && player.playing) {
      void playJellyfin(jellyfinItem, player.position, choices, pendingQueue?.entry).catch(error => message(error.message));
    } else message('Audio will change when you resume.');
  },
});
const resumeCards = new WeakMap();
const watchSync = createWatchSync({
  storage, post: jellyfinPost,
  refresh() {
    catalogueTrail.length = 0;
    catalogueLoaded = false;
    if (!$('#jellyfin').hidden) void browseJellyfin(cataloguePath, 0, catalogueSearch);
  },
  updateCards(item, position, duration) {
    for (const card of document.querySelectorAll('#jf-catalogue .jf-card')) {
      resumeCards.get(card)?.(item.id, position, duration);
    }
  },
});
const player = new CanvasPlayer($('canvas'), {
  keepForNext: () => Boolean(((youtube.session || jellyfinItem) && listening.queue.length) || (listening.autoplay && jellyfinItem?.type === 'Episode')),
  onNetwork(waiting) { $('#network-wait').hidden = !waiting; },
  onState(state, naturalEnd = false) {
    const pausedTarget = state === 'paused' ? pendingJump?.target : undefined;
    cancelJump();
    lastVideoTap = undefined;
    playbackState = state;
    theaterPanel.classList.toggle('has-playback', Boolean(player.url));
    showTheaterToolbar();
    $('#audio-control').hidden = !player.options?.audioUrl || !['playing', 'paused', 'error'].includes(state);
    $('#switch-audio').textContent = player.options?.browserAudio ? 'Use Web Audio' : 'Use browser audio';
    $('#state').textContent = state;
    if (state === 'stopped') {
      diagnosticsPanel.open = false;
      if (!jellyfinItem && !youtube.session) $('#title').textContent = 'Your screen is ready';
    }
    if ((state === 'paused' || state === 'ended') && $('#message').textContent.startsWith('Playing · ')) message('');
    const toggle = $('#toggle');
    toggle.textContent = state === 'playing' ? '❚❚' : '▶';
    toggle.setAttribute('aria-label', state === 'playing' ? 'Pause' : state === 'ended' ? 'Replay' : 'Play');
    theaterPanel.dataset.state = state;
    if (state === 'loading' || state === 'stopped' || state === 'error') {
      resolutionLabel.hidden = true;
      resolutionLabel.textContent = '';
    }
    updateQualityControl();
    seekControl.disabled = !player.url || !player.duration || Boolean(player.options?.live);
    const audioPoster = $('#audio-poster');
    audioPoster.hidden = !player.options?.audioOnly || !['playing', 'paused', 'ended'].includes(state);
    if (!audioPoster.hidden) audioPoster.querySelector('strong').textContent = $('#title').textContent;
    if (state === 'playing' && player.options?.audioOnly) {
      player.ctx.clearRect(0, 0, player.canvas.width, player.canvas.height);
      resolutionLabel.hidden = false;
      resolutionLabel.textContent = 'Audio only';
    }
    if (state === 'playing') updateTimeline(player.position, player.duration);
    if (state === 'loading') {
      reportText.hidden = true;
      reportStatus.textContent = '';
      updateTimeline(player.position, player.duration);
    }
    if (state === 'stopped') updateTimeline(0, 0);
    for (const jump of jumpControls) jump.disabled = seekControl.disabled;
    if (diagnosticsPanel.open) renderDiagnostics();
    screenEmpty.hidden = ['playing', 'paused', 'ended'].includes(state);
    screenEmpty.querySelector('strong').textContent = state === 'loading' ? 'Opening video…' :
      state === 'error' ? 'Playback stopped' : 'Select a video to play';
    if (state === 'paused') {
      if (pausedTarget !== undefined) player.seek(pausedTarget);
      saveProgress(true);
    }
    if (state === 'ended') {
      if (naturalEnd) void finishSelection().catch(error => message(error.message));
      else void releaseJellyfin().catch(() => {});
    }
  },
  onFirstFrame() {
    const startup = player.options?.startup;
    if (startup && !player.options.audioOnly) startup.selectionMs ??= performance.now() - startup.selectedAt;
    youtube.markFrame();
    if (jellyfinGrant) watchSync.frame(player.position, player.duration);
    if (pendingQueue?.request === playbackRequest) {
      listening.remove(pendingQueue.entry);
      pendingQueue = undefined;
      renderQueue();
    }
  },
  onVideoSize(width, height) {
    resolutionLabel.hidden = false;
    resolutionLabel.textContent = `${width} × ${height}`;
    updateQualityControl();
  },
  onTime(time, duration) {
    if (jellyfinItem) {
      tracks.render(time);
      if (player.playing && jellyfinGrant) watchSync.tick(time);
    }
    updateTimeline(time, duration);
    if (player.playing) saveProgress(false);
  },
  onError(error) {
    if (player.options?.recoverJellyfin?.(error)) return;
    if (!youtube.handlePlayerError(error)) message(error.message || String(error));
  },
  onSkip: message,
  onSkipFailure() {
    $('#skip-sponsors').checked = false;
    youtube.disableSponsorSkips();
    message('Sponsor skip did not load. Resuming with sponsor skipping off.');
  },
});

function updateQualityControl() {
  lowerQualityButton.hidden = playbackState !== 'playing' || resolutionLabel.hidden ||
    player.options?.live || !player.options?.adaptOnLateFrames || player.canvas.height <= 480;
}

function updateTimeline(time, duration) {
  const live = Boolean(player.options?.live);
  seekControl.disabled = !duration || live || playbackState === 'loading' || !player.url;
  for (const jump of jumpControls) {
    if (jump.disabled !== seekControl.disabled) jump.disabled = seekControl.disabled;
  }
  if (seekControl.disabled) scrubbing = false;
  if (scrubbing || pendingJump) return;
  const progress = duration ? Math.min(1000, Math.round(time / duration * 1000)) : 0;
  if (Number(seekControl.value) !== progress) seekControl.value = progress;
  showTimelinePosition(time, duration, progress, live);
}

function showTimelinePosition(time, duration, progress, live = false) {
  const label = live ? `LIVE · ${fmt(time)}` : `${fmt(time)} / ${fmt(duration)}`;
  if (timeLabel.textContent !== label) {
    timeLabel.textContent = label;
    seekControl.setAttribute('aria-valuetext', label);
  }
  const fill = `${progress / 10}%`;
  if (seekControl.style.getPropertyValue('--seek-progress') !== fill) seekControl.style.setProperty('--seek-progress', fill);
}

let serverRevision;
function renderDiagnostics() {
  const stats = player.getDiagnostics();
  reportButton.disabled = !stats;
  const ms = value => value == null ? '—' : `${Math.round(value)} ms`;
  const startup = player.options?.startup;
  const values = {
    revision: serverRevision ?? '—',
    route: startup?.route ?? (player.options?.live ? 'Firefox' : '—'),
    selection: ms(startup?.selectionMs),
    lookup: ms(startup?.lookupMs),
    confirmation: ms(startup?.playMs),
    playlist: ms(startup?.captureMs),
    reserve: player.metrics?.reserveSeconds ? player.metrics.reserveSeconds + ' s' : '—',
    firstFrame: ms(stats?.firstFrameMs),
    requests: stats?.requests ?? '—',
    failedRequests: stats?.failedRequests ?? '—',
    headerWait: ms(stats?.headerWaitMaxMs),
    resolution: stats?.width ? `${stats.width} × ${stats.height}` : '—',
    decoder: stats?.hardwareAcceleration === 'prefer-hardware' ? 'Hardware requested' :
      stats?.hardwareAcceleration === 'no-preference' ? 'Browser default after decoder error' : '—',
    framesDrawn: stats?.framesDrawn ?? '—',
    lateFrames: stats?.lateFrames ?? '—',
    drawRate: stats?.drawFps == null ? '—' : `${stats.drawFps.toFixed(1)} fps`,
    drawWindow: stats?.drawWindowMs > 0 ? `${(stats.drawWindowMs / 1000).toFixed(1)} s` : '—',
    longestFrameGap: ms(stats?.longestFrameGapMs),
    longFrameGaps: stats?.width ? stats.longFrameGaps : '—',
    frameWait: ms(stats?.frameWaitMaxMs),
    audioAhead: stats?.audioAheadMs == null ? '—' : `${ms(stats.audioAheadMs)} · ${stats.audioOutput}`,
    sourceTime: youtube.mode === 'capture' && youtube.session?.samples?.length
      ? fmt(youtube.session.samples.at(-1).source) : '—',
    audioActivity: stats?.audioBuffers ? stats.activeBuffers + ' / ' + stats.audioBuffers : '—',
    audioGaps: stats?.audioBuffers ? stats.audioGaps + ' · ' + ms(stats.maxAudioGapMs) : '—',
  };
  for (const [name, value] of Object.entries(values)) {
    if (diagnosticFields[name].textContent !== String(value)) diagnosticFields[name].textContent = value;
  }
}

const reportButton = $('#copy-playback-report');
const reportText = $('#playback-report');
const reportStatus = $('#playback-report-status');

reportButton.addEventListener('click', async () => {
  if (!player.getDiagnostics()) return;
  renderDiagnostics();
  const lines = Array.from(diagnosticsPanel.querySelectorAll('dl > div'), entry =>
    entry.querySelector('dt').textContent + ': ' + entry.querySelector('dd').textContent);
  const report = ['TeslaOpenPlay playback report', 'Playback state: ' + playbackState,
    'Position: ' + fmt(player.position) + ' / ' + fmt(player.duration), ...lines].join('\n');
  try {
    await navigator.clipboard.writeText(report);
    reportText.hidden = true;
    reportStatus.textContent = 'Playback report copied.';
  } catch {
    reportText.value = report;
    reportText.hidden = false;
    reportText.focus();
    reportText.select();
    reportStatus.textContent = 'Select and copy the report below.';
  }
});

diagnosticsPanel.addEventListener('toggle', () => {
  clearInterval(diagnosticsTimer);
  if (diagnosticsPanel.open) {
    renderDiagnostics();
    diagnosticsTimer = setInterval(renderDiagnostics, 1000);
  }
  showTheaterToolbar();
});

function fmt(time) {
  time = Number.isFinite(time) ? Math.max(0, Math.floor(time)) : 0;
  const minutes = Math.floor(time / 60);
  const hours = Math.floor(minutes / 60);
  return (hours ? hours + ':' + String(minutes % 60).padStart(2, '0') : minutes) +
    ':' + String(time % 60).padStart(2, '0');
}

function showAuth(user) {
  jellyfinAuthRevision++;
  watchSync.account(user);
  $('#quick-cancel').hidden = true;
  $('#jf-signin-hint').textContent = 'Sign in to explore your library.';
  $('#signin').hidden = !!user;
  $('#library').hidden = !user;
  updateSearch();
  if (!user) {
    listening.queue = listening.queue.filter(row => row.service !== 'jellyfin');
    renderQueue();
    sourceScroll.jellyfin = 0;
    catalogueRequest?.abort();
    catalogueRequest = undefined;
    resumeCatalogue = undefined;
    catalogueLoaded = false;
    cataloguePath = [];
    catalogueSearch = '';
    catalogueTrail.length = 0;
    catalogueOffset = null;
    $('#jf-search').reset();
    $('#jf-more').hidden = true;
    $('#jf-catalogue-nav').hidden = true;
    $('#quick-connect').textContent = 'Quick Connect';
    $('#quick-connect-status').textContent = '';
    $('#quick-connect-status').hidden = true;
    $('#jf-status').textContent = '';
    $('#jf-catalogue').setAttribute('aria-busy', 'false');
    replaceArtworkCards($('#jf-catalogue'));
  } else if (!$('#jellyfin').hidden && !catalogueLoaded) {
    void browseJellyfin([]);
  }
}

function checkJellyfinSession(initial = false) {
  const revision = jellyfinAuthRevision;
  if (jellyfinAuthCheck?.revision === revision) return jellyfinAuthCheck.promise;
  const check = { revision };
  jellyfinAuthCheck = check;
  check.promise = fetch('/api/jellyfin/me').then(async res => {
    if (revision !== jellyfinAuthRevision) return;
    if (initial) {
      if (res.status === 404) $('nav [data-tab="jellyfin"]').hidden = true;
      else {
        const user = res.ok && (await res.json()).user;
        if (revision === jellyfinAuthRevision) showAuth(user || res.ok);
      }
      return;
    }
    if (res.status !== 401 || $('#library').hidden) return;
    if (jellyfinItem) {
      ++playbackRequest;
      void leaveJellyfin().catch(() => {});
      void player.stop();
      setTheaterMode(false);
    }
    showAuth(false);
    $('#jf-signin-hint').textContent = 'Your Jellyfin sign-in expired. Sign in again to continue.';
  }).catch(() => {
    if (initial && revision === jellyfinAuthRevision) showAuth(false);
  }).finally(() => {
    if (jellyfinAuthCheck === check) jellyfinAuthCheck = undefined;
  });
  return check.promise;
}

function saveProgress(force) {
  const session = youtube.session;
  if (!session || session.item.live || player.ended || !listening.remember) return;
  if (!force && performance.now() - savedAt < 10000) return;
  const capture = youtube.mode === 'capture';
  if (!capture && !(youtube.mode === 'direct' && session.started)) return;
  const position = capture ? viewerPosition(session, player.consumedCaptureTime()) : player.position;
  listening.record({ ...session.item, duration: player.duration || session.item.duration }, position);
  savedAt = performance.now();
  if (force || $('#local-history').open) renderHistory();
}

function rememberBeforeSwitch() {
  cancelJump();
  lastVideoTap = undefined;
  nextEpisodeCheck?.abort();
  if (player.playing || player.paused) saveProgress(true);
  pendingQueue = undefined;
}

function action(label, run) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.onclick = () => Promise.resolve().then(run).catch(error => message(error.message));
  return button;
}

function withQueueActions(card, service, item) {
  const wrap = document.createElement('div');
  wrap.className = 'queue-card';
  const controls = document.createElement('div');
  controls.className = 'queue-actions';
  function add(next) {
    const ok = listening.add(service, item, next);
    renderQueue();
    const notice = $('#queue-notice');
    notice.hidden = false;
    notice.textContent = !ok ? 'Queue full · remove an item first.' :
      (next ? 'Playing next · ' : 'Queued · ') + (item.title || item.name);
    const text = notice.textContent;
    clearTimeout(queueNoticeTimer);
    queueNoticeTimer = setTimeout(() => { if (notice.textContent === text) notice.textContent = ''; }, 3000);
  }
  controls.append(action('Play next', () => add(true)), action('+ Queue', () => add(false)));
  if (service === 'jellyfin') {
    const restart = action('Start over', () => playJellyfin(item, 0).catch(error => message(error.message)));
    restart.hidden = !item.resumeAt;
    restart.className = 'start-over';
    controls.append(restart);
  }
  wrap.append(card, controls);
  return wrap;
}

function updateResumeBadge(badge) {
  const at = listening.resume(badge.dataset.video);
  badge.hidden = !at;
  badge.textContent = at ? 'Resume ' + fmt(at) : '';
}

function renderHistory() {
  document.querySelectorAll('.resume-badge').forEach(updateResumeBadge);
  const root = $('#history-rows');
  root.replaceChildren();
  for (const item of listening.history) {
    const row = document.createElement('div');
    row.className = 'list-row';
    row.append(action((item.at ? 'Resume ' + fmt(item.at) : 'Replay') + ' · ' + item.title,
      () => playYouTube(item, { position: item.at })));
    if (item.at) row.append(action('From start', () => playYouTube(item, { position: 0 })));
    row.append(action('Remove', () => {
      listening.history = listening.history.filter(entry => entry.id !== item.id);
      listening.persist();
      renderHistory();
    }));
    root.append(row);
  }
  if (!root.children.length) root.textContent = 'No recent videos on this browser.';
}

function renderQueue() {
  const root = $('#queue-rows');
  root.replaceChildren();
  $('#queue-count').textContent = listening.queue.length;
  $('#queue-play').disabled = $('#queue-clear').disabled = $('#next-queued').hidden = !listening.queue.length;
  for (const entry of listening.queue) {
    const row = document.createElement('div');
    row.className = 'list-row';
    const item = entry.item;
    row.append(action(entry.service === 'youtube' ? item.title : [item.series, item.name].filter(Boolean).join(' · '),
      () => playQueued(entry)));
    if (entry !== listening.queue[0]) row.append(action('Move first', () => {
      listening.add(entry.service, item, true);
      renderQueue();
    }));
    row.append(action('Remove', () => { listening.remove(entry); renderQueue(); }));
    root.append(row);
  }
  if (!root.children.length) root.textContent = 'Use Play next or + Queue on a video.';
}

async function playQueued(entry = listening.queue[0]) {
  if (!entry || !listening.queue.includes(entry)) return;
  // A failed lookup must leave the entry available for another attempt.
  return entry.service === 'youtube' ? playYouTube(entry.item, {}, entry)
    : playJellyfin(entry.item, entry.item.resumeAt || 0, undefined, entry);
}

async function finishSelection() {
  const request = playbackRequest;
  const episode = jellyfinItem;
  const session = youtube.session;
  if (!session && !episode) return;
  const cleanup = episode ? releaseJellyfin(true).catch(() => {}) : undefined;
  if (session) {
    listening.record(session.item, 0, true);
    renderHistory();
  }
  if (listening.queue.length) return playQueued();
  if (youtube.mode === 'capture') {
    await youtube.stop();
    if (request === playbackRequest) setTheaterMode(false);
    return;
  }
  await cleanup;
  if (request !== playbackRequest || !player.ended || !listening.autoplay || episode?.type !== 'Episode') return;
  const check = nextEpisodeCheck = new AbortController();
  message('Checking for the next episode…');
  try {
    const { next } = await api('/api/jellyfin/catalogue?' + new URLSearchParams({ nextEpisode: episode.id }),
      { signal: AbortSignal.any([check.signal, AbortSignal.timeout(14000)]) });
    if (check.signal.aborted || request !== playbackRequest || !player.ended || jellyfinItem !== episode) return;
    if (listening.queue.length) return playQueued();
    if (next && listening.autoplay) return playJellyfin(next);
    message('End of series.');
  } catch (error) {
    if (!check.signal.aborted && request === playbackRequest) message('Could not load the next episode.');
  } finally {
    if (nextEpisodeCheck === check) nextEpisodeCheck = undefined;
    if (request === playbackRequest && player.ended) player.discardPreparedAudio();
  }
}

$('#remember-history').checked = listening.remember;
$('#remember-history').onchange = event => {
  listening.remember = event.target.checked;
  if (!listening.remember) listening.history = [];
  listening.persist();
  renderHistory();
};
$('#history-clear').onclick = () => { listening.history = []; listening.persist(); renderHistory(); };
$('#next-episode').checked = listening.autoplay;
$('#next-episode').onchange = event => {
  listening.autoplay = event.target.checked;
  if (!listening.autoplay) nextEpisodeCheck?.abort();
  listening.persist();
};
$('#queue-clear').onclick = () => { listening.queue = []; listening.persist(); renderQueue(); };
$('#queue-play').onclick = $('#next-queued').onclick = () => playQueued().catch(error => message(error.message));
$('#local-history').ontoggle = renderHistory;
renderQueue();
renderHistory();

function renderYouTubeCards(items, view) {
  const root = $('#yt-results');
  replaceArtworkCards(root);
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'yt-empty';
    empty.textContent = view === 'search' ? 'No videos match that search.' : 'No videos in this feed yet.';
    root.append(empty);
    return;
  }
  const cards = document.createDocumentFragment();
  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'yt-card';
    const thumbnail = document.createElement('span');
    thumbnail.className = 'yt-thumbnail';
    thumbnail.dataset.initial = Array.from(item.title?.trim() || '▶')[0].toUpperCase();
    thumbnail.dataset.shade = item.id.charCodeAt(item.id.length - 1) % 5;
    const image = document.createElement('img');
    const base = 'https://i.ytimg.com/vi/' + encodeURIComponent(item.id);
    image.sizes = '(max-width: 490px) 92vw, (max-width: 740px) 46vw, (max-width: 1120px) 30vw, 23vw';
    image.addEventListener('error', () => image.remove(), { once: true });
    thumbnail.append(image);
    loadNearbyArtwork(image, () => {
      image.srcset = base + '/mqdefault.jpg 320w, ' + base + '/hqdefault.jpg 480w';
      image.src = base + '/mqdefault.jpg';
    });
    const seconds = Number(item.duration);
    const duration = item.durationLabel || (seconds > 0 && Number.isFinite(seconds) ? fmt(seconds) : '');
    if (item.live || duration) {
      const badge = document.createElement('span');
      badge.className = item.live ? 'yt-duration yt-live' : 'yt-duration';
      badge.textContent = item.live ? 'Live' : duration;
      thumbnail.append(badge);
    }
    const title = document.createElement('strong');
    title.textContent = item.title;
    title.dir = 'auto';
    button.append(thumbnail, title);
    if (item.uploader || item.metadata) {
      const channel = document.createElement('span');
      channel.className = 'yt-channel';
      channel.textContent = [item.uploader, item.metadata].filter(Boolean).join(' · ');
      channel.dir = 'auto';
      button.append(channel);
    }
    button.onclick = () => playYouTube(item).catch(error => {
      const status = $('#yt-library-status');
      status.textContent = error.message;
      status.hidden = false;
    });
    const badge = document.createElement('span');
    badge.className = 'resume-badge';
    badge.dataset.video = item.id;
    updateResumeBadge(badge);
    button.append(badge);
    cards.append(withQueueActions(button, 'youtube', item));
  }
  root.append(cards);
}

function begin(title, url, options = {}) {
  if (!options.onPlaybackStage) message('');
  $('#screen-empty').hidden = true;
  $('#title').textContent = title;
  if (options.live || options.jellyfinHls) options = { ...options, backgroundEnabled: backgroundPlayback.checked };
  void player.play(url, $('#skip-sponsors').checked ? options : { ...options, sponsors: [] });
}

function updateCaptureControls(mode) {
  const active = mode === 'capture' || mode === 'capture-starting';
  $('#player-source-controls').hidden = mode !== 'capture';
  $('#play-firefox').hidden = youtube.session?.audioOnly || !captureAvailable || !['direct', 'failed'].includes(mode);
  if (active || mode === 'starting' || mode === 'capture-paused') $('#seek').disabled = true;
}

function capturePost(path, body = {}, options = {}) {
  return api('/capture/' + path, {
    ...options, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function checkCaptureCapability() {
  try {
    const signal = AbortSignal.timeout(3000);
    const data = await api('/api/capabilities', { signal });
    serverRevision = /^[0-9a-f]{40}$/.test(data.revision ?? '') ? data.revision.slice(0, 10) : undefined;
    $('#playback-check').hidden = data.playbackCheck !== true;
    captureAvailable = data.localCapture === true;
    qualitySelect.querySelector('[value="720p15"]').hidden = !captureAvailable;
    if (!captureAvailable && qualitySelect.value === '720p15') qualitySelect.value = '720p30';
    if (data.signedInYoutube && !signedInYoutube) {
      signedInYoutube = true;
      feeds.hidden = false;
      updateFeeds();
      $('#yt-account-name').hidden = false;
      $('#yt-account-setting').hidden = false;
      if (!libraryView) {
        if ($('#youtube').hidden) resumeLibrary = ['home'];
        else void loadYouTubeLibrary('home');
      }
    }
  } catch {
    captureAvailable = false;
  }
  updateCaptureControls(youtube.mode);
  return captureAvailable;
}

let captureCapability;
const youtube = new YouTubePlayback({
  player, api, begin, message, update: updateCaptureControls,
  capture: {
    async available() {
      if (await captureCapability) return true;
      captureCapability = checkCaptureCapability();
      return captureCapability;
    },
    open: (item, position, skipSponsors, quality, lease) => capturePost('control', {
      live: Boolean(item.live), skipSponsors, quality,
      action: 'open', videoId: item.id, lease,
      ...(position >= 1 ? { startAt: Math.floor(position) } : {}),
    }),
    play: (videoId, position, lease) => capturePost('control', {
      action: 'play', videoId, lease,
      ...(position >= 1 ? { startAt: Math.floor(position) } : {}),
    }),
    stop: (lease, options) => capturePost('stop', { lease }, options),
    control: (action, lease) => capturePost('control', { action, lease }),
    async start(videoId, signal, quality, owner) {
      const { lease, tag } = await capturePost('start', { quality, videoId, lease: owner });
      if (lease !== owner) throw new Error('Firefox ownership changed. Reload the player and try again.');
      this.tag = tag;
      return lease;
    },
    status(signal) {
      return api('/capture/status', { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
    },
    async waitUntilReady(signal) {
      for (let attempt = 0; attempt < 36; attempt++) {
        signal.throwIfAborted();
        const status = await this.status(signal);
        const failure = captureError(status, this.tag);
        if (failure) throw new Error(failure);
        if (status.state === 'ready') return;
        // Poll more closely around the first two completed segments.
        await new Promise(resolve => setTimeout(resolve, attempt >= 3 && attempt < 15 ? 500 : 1000));
      }
      throw new Error('Firefox capture did not become ready in time.');
    },
  },
});
captureCapability = checkCaptureCapability();

$('#playback-check').onclick = async () => {
  settings.close();
  rememberBeforeSwitch();
  const request = ++playbackRequest;
  try {
    requireBrowserPlayback(window);
    player.preparePlayback();
    setTheaterMode(true);
    const height = qualitySelect.value === '480p30' ? 480 : 720;
    await Promise.all([leaveJellyfin(), youtube.replace(null, true, { requireIdle: true })]);
    if (request !== playbackRequest) return;
    diagnosticsPanel.open = true;
    begin(`Playback check · ${height}p30`, `/assets/openplay-check-${height}.m3u8`, { duration: 60 });
  } catch (error) {
    if (request !== playbackRequest) return;
    player.discardPreparedAudio();
    message(error.message);
  }
};

async function playYouTube(item, options = {}, queued) {
  rememberBeforeSwitch();
  savedAt = -Infinity;
  requireBrowserPlayback(window);
  ++playbackRequest;
  if (queued) pendingQueue = { request: playbackRequest, entry: queued };
  $('#title').textContent = item.title;
  const previousRelease = leaveJellyfin();
  setTheaterMode(true);
  player.preparePlayback();
  await youtube.select(item, {
    firefox: signedInYoutube && $('#yt-account-playback').checked,
    skipSponsors: $('#skip-sponsors').checked, quality: qualitySelect.value,
    position: item.live ? 0 : listening.resume(item.id), ...options, previousRelease,
  });
}

lowerQualityButton.onclick = async () => {
  lowerQualityButton.hidden = true;
  const position = player.position;
  try {
    if (jellyfinItem) {
      await playJellyfin(jellyfinItem, position, { ...jellyfinResume, automatic: false, bandwidthSaver: true });
    } else if (youtube.mode === 'direct' && youtube.session) {
      await playYouTube(youtube.session.item, { quality: '480p30', position, firefox: false });
    }
  } catch (error) {
    updateQualityControl();
    message(error.message);
  }
};

$('#play-firefox').onclick = () => {
  const item = youtube.session?.item;
  const position = youtube.session?.started ? player.position : (youtube.session?.position ?? 0);
  if (item) playYouTube(item, { firefox: true, position }, pendingQueue?.entry).catch(error => message(error.message));
};
for (const [id, action] of [['player-source-back', 'back'], ['player-source-toggle', 'toggle'],
  ['player-source-forward', 'forward']]) {
  $('#' + id).onclick = () => youtube.controlCapture(action).catch(error => message(error.message));
}

document.querySelectorAll('nav button').forEach(button => button.addEventListener('click', () => {
  const source = button.dataset.tab;
  const previous = $('#youtube').hidden ? 'jellyfin' : 'youtube';
  if (source === previous) return;
  sourceScroll[previous] = Math.max(0, window.scrollY);
  document.querySelectorAll('nav button').forEach(b => {
    b.classList.toggle('active', b === button);
    b.setAttribute('aria-pressed', String(b === button));
  });
  for (const id of ['jellyfin', 'youtube']) $('#' + id).hidden = id !== source;
  updateSearch();
  if (source === 'youtube') {
    catalogueRequest?.abort();
    catalogueRequest = undefined;
  } else {
    libraryRequest?.abort();
    libraryRequest = undefined;
  }
  resumeVisibleBrowsing();
  window.scrollTo(0, sourceScroll[source]);
}));
$('#login').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button');
  if (submit.disabled) return;
  const data = new FormData(form);
  const hint = $('#jf-signin-hint');
  submit.disabled = true;
  $('#quick-connect').disabled = true;
  quickConnectLookup?.abort();
  ++quickConnectRequest;
  $('#quick-cancel').hidden = true;
  $('#quick-connect-status').hidden = true;
  hint.textContent = 'Signing in…';
  try {
    const result = await jellyfinPost('login', { username: data.get('username'), password: data.get('password') });
    form.reset();
    showAuth(result.user || true);
  } catch (error) {
    form.elements.password.value = '';
    hint.textContent = error.message;
    form.elements.password.focus();
  } finally {
    submit.disabled = false;
    $('#quick-connect').disabled = false;
  }
});
let quickConnectRequest = 0, quickConnectLookup;
$('#quick-cancel').onclick = () => {
  quickConnectLookup?.abort();
  ++quickConnectRequest;
  $('#quick-connect-status').hidden = true;
  $('#quick-connect-status').textContent = '';
  $('#quick-connect').textContent = 'Quick Connect';
  $('#quick-cancel').hidden = true;
};
function jellyfinPost(path, body, options = {}) {
  return api('/api/jellyfin/' + path, {
    ...options, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

$('#quick-connect').onclick = async () => {
  quickConnectLookup?.abort();
  const { signal } = quickConnectLookup = new AbortController();
  const request = ++quickConnectRequest;
  const status = $('#quick-connect-status');
  const button = $('#quick-connect');
  button.textContent = 'Get a new code';
  $('#quick-cancel').hidden = false;
  status.hidden = false;
  status.textContent = 'Requesting a code…';
  try {
    const challenge = await jellyfinPost('quick-connect/start', {}, { signal });
    if (request !== quickConnectRequest) return;
    status.textContent = `Enter code ${challenge.code} in Settings → Quick Connect on a device already signed in to Jellyfin.`;
    const deadline = Date.now() + challenge.expiresIn * 1000;
    while (request === quickConnectRequest && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2500));
      if (request !== quickConnectRequest) return;
      const result = await jellyfinPost('quick-connect/poll', { handle: challenge.handle }, { signal });
      if (request !== quickConnectRequest) return;
      if (result.user) {
        status.hidden = true;
        status.textContent = '';
        button.textContent = 'Quick Connect';
        showAuth(result.user || true);
        return;
      }
    }
    if (request === quickConnectRequest) status.textContent = 'This code expired. Get a new code to try again.';
  } catch (error) {
    if (request === quickConnectRequest) status.textContent = error.message;
  }
};

$('#logout').onclick = async () => {
  const stopPlayback = Boolean(jellyfinItem);
  if (stopPlayback) ++playbackRequest;
  const cleanup = leaveJellyfin().catch(error => error);
  try {
    if (stopPlayback) await player.stop();
    const cleanupError = await cleanup;
    await jellyfinPost('logout', {});
    showAuth(false);
    if (cleanupError) message(cleanupError.message);
  } catch (error) {
    message(error.message);
  }
};
let catalogueRequest;
let resumeCatalogue;
let catalogueLoaded = false;
let cataloguePath = [];
let catalogueOffset = null;
let catalogueSearch = '';
// Depth zero holds a search, deeper entries hold folders on the current path only.
const catalogueTrail = [];
let jellyfinRetryPosition = 0;

const movieZoom = $('#movie-zoom');
function applyMovieZoom() {
  $('.screen').style.setProperty('--movie-zoom', movieZoom.value);
}
movieZoom.onchange = () => {
  applyMovieZoom();
  showTheaterToolbar();
};

async function playJellyfin(item, startAt = 0, resume, queued) {
  rememberBeforeSwitch();
  requireBrowserPlayback(window);
  const zoom = jellyfinItem?.id === item.id ? movieZoom.value : '1';
  const previousRelease = leaveJellyfin();
  jellyfinItem = item;
  movieZoom.hidden = false;
  movieZoom.value = zoom;
  applyMovieZoom();
  jellyfinResume = resume;
  // A failed lookup has no player URL. Avoid reusing the last title's clock.
  jellyfinRetryPosition = startAt;
  setTheaterMode(true);
  const request = ++playbackRequest;
  if (queued) pendingQueue = { request, entry: queued };
  const controller = jellyfinLookup = new AbortController();
  const started = performance.now();
  const automatic = resume?.automatic ?? (jellyfinQuality.value === 'auto');
  let bandwidthSaver = resume?.bandwidthSaver ?? initialSaver(jellyfinQuality.value, qualitySelect.value, navigator.connection);
  let reducedOnStall = resume?.reducedOnStall ?? false;
  let saverUnavailable = resume?.saverUnavailable ?? false;
  let alternateTried = resume?.alternateTried ?? false;
  let lighterTried = resume?.lighterTried ?? false;
  let renewed = false;
  let choices = resume ?? {};
  let attempts = 0;
  let phase = '';
  $('#title').textContent = item.name;
  player.preparePlayback();
  try {
    const stopped = youtube.replace(null, true, { requireIdle: true });
    wait('Asking Jellyfin for sources');
    await Promise.all([previousRelease, stopped]);
    await open(resume?.conversion, resume?.source, resume?.alternateSource);
  } catch (error) {
    if (request !== playbackRequest) return;
    clearJellyfinElapsed();
    player.discardPreparedAudio();
    message(error.message);
  }

  function wait(detail) {
    phase = detail;
    theaterPanel.classList.add('opening-source');
    screenEmpty.querySelector('strong').textContent = 'Opening video…';
    message(item.name + ' · ' + detail + '…');
    const elapsed = $('#playback-elapsed');
    elapsed.hidden = false;
    const tick = () => { elapsed.textContent = Math.floor((performance.now() - started) / 1000) + ' s'; };
    clearInterval(jellyfinWaitTimer);
    tick();
    jellyfinWaitTimer = setInterval(tick, 1000);
  }

  async function open(conversion, source = 0, alternateSource = null, position = startAt, lighter = false) {
    if (request !== playbackRequest) return;
    attempts++;
    jellyfinRetryPosition = position;
    if (conversion) wait('Requesting ' + conversion.toUpperCase() + ' audio from Jellyfin');
    else if (source) wait('Trying another Jellyfin source');
    try {
      await releaseJellyfinGrant();
      if (request !== playbackRequest) return;
      const query = selectionQuery(choices, tracks.language, { source, conversion, bandwidthSaver, lighter });
      const media = await api('/api/jellyfin/playback/' + encodeURIComponent(item.id) + '?' + query, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(75_000)]),
      });
      if (request !== playbackRequest) {
        void releaseJellyfinGrant(media.grant).catch(() => {});
        return;
      }
      if (lighter && media.duration > 0 && position >= media.duration) {
        await releaseJellyfinGrant(media.grant);
        throw Object.assign(new Error('The lighter version ends before your current position.'), { status: 409 });
      }
      jellyfinGrant = media.grant;
      // A different edition may be shorter than Jellyfin's stored resume point.
      if (media.duration > 0 && position >= media.duration) {
        position = 0;
        jellyfinRetryPosition = 0;
      }
      jellyfinResume = choices = {
        ...selectedVersion(media, choices, tracks.language), alternateTried, lighterTried,
        automatic, bandwidthSaver, reducedOnStall, saverUnavailable, conversion,
      };
      tracks.attach(media, jellyfinResume);
      watchSync.attach(media.grant, item, media.duration);
      let played = false;
      const canReduceQuality = !bandwidthSaver && !saverUnavailable &&
        (media.serverTranscoding || media.sourceHeight > 480 || media.sourceBitrate > 2_100_000);
      begin(item.name, media.streamUrl, {
        startup: { selectedAt: started, lookupMs: performance.now() - started,
          route: media.serverTranscoding ? 'Jellyfin · converted' : 'Jellyfin · direct' },
        duration: media.duration, startAt: position, startupMs: 75_000, preserveAudioOnError: true,
        adaptOnLateFrames: canReduceQuality,
        fetchFn: fetchJellyfinMedia, jellyfinHls: media.serverTranscoding,
        audioOrdinal: media.audioOrdinal, onCaptionTime: tracks.render,
        monitorDelivery: automatic && (canReduceQuality || media.serverTranscoding) &&
          media.streamUrl.includes('.m3u8') ? monitorDelivery : undefined,
        canSwitchVersion: media.hasLighter && !lighterTried && attempts < 4,
        onDeliveryLimit() {
          if (request === playbackRequest) message('Jellyfin is preparing video slower than playback. No further automatic switch is available.');
        },
        onPlaybackStage(stage) {
          if (request !== playbackRequest) return;
          if (stage === 'playing') {
            const wasPlaying = played;
            played = true;
            clearJellyfinElapsed();
            const route = media.serverTranscoding ? 'Jellyfin converted stream' : 'Jellyfin direct stream';
            const quality = saverUnavailable ? '480p unavailable · using preferred quality' :
              automatic && bandwidthSaver ? 'Auto selected 480p' : reducedOnStall ? '480p bandwidth saver' : route;
            message(wasPlaying ? '' : 'Playing · ' + (lighter ? 'Auto selected a lighter version' : quality));
          } else {
            wait({
              opening: media.serverTranscoding ? 'Waiting for Jellyfin to prepare the stream' : 'Waiting for stream data',
              checking: 'Checking video and audio codecs',
              buffering: 'Buffering the first video frames and audio',
            }[stage]);
          }
        },
        recoverJellyfin(error) {
          if (request !== playbackRequest) return false;
          const releasing = releaseJellyfin();
          clearJellyfinElapsed();
          if (error.code === 'JELLYFIN_AUTH_REQUIRED') {
            void releasing.catch(() => {});
            player.discardPreparedAudio();
            message(error.message);
            void checkJellyfinSession();
            return true;
          }
          const switchFile = error.code === 'JELLYFIN_SOURCE_SLOW' && automatic && media.version && !lighterTried;
          const reduce = error.code === 'PLAYBACK_MEDIA_STALLED' && canReduceQuality;
          if (played && attempts < 4 && (switchFile || reduce)) {
            const at = player.position;
            if (switchFile) {
              lighterTried = choices.lighterTried = true;
              wait('Switching to a lighter Jellyfin version');
            } else {
              if (automatic && !document.hidden) rememberWeakConnection();
              bandwidthSaver = reducedOnStall = true;
              wait('Switching Jellyfin to 480p bandwidth saver');
            }
            void releasing.then(() => switchFile ? open(undefined, media.sourceIndex, null, at, true)
              : open(conversion, media.sourceIndex, media.nextSource ?? alternateSource, at)).catch(failure => {
              if (request !== playbackRequest) return;
              clearJellyfinElapsed();
              player.discardPreparedAudio();
              message(failure.message);
            });
            return true;
          }
          void releasing.catch(() => {});
          if (error.code === 'JELLYFIN_MEDIA_GONE' && !renewed && attempts < 4) {
            renewed = true;
            wait('Reopening the Jellyfin stream');
            void open(conversion, media.sourceIndex, media.nextSource ?? alternateSource, player.position);
            return true;
          }
          if (!played && attempts < 4) {
            const codec = error.code === 'UNSUPPORTED_MEDIA_CODEC';
            const fallback = !media.serverTranscoding && !conversion ? 'aac' :
              conversion !== 'opus' && codec && error.track === 'audio' ? 'opus' : null;
            if (fallback) {
              void open(fallback, media.sourceIndex, media.nextSource ?? alternateSource, position);
              return true;
            }
            if (tryAnother(media.nextSource ?? alternateSource)) return true;
          }
          player.discardPreparedAudio();
          message((played ? 'Jellyfin playback stopped' : phase) + ' · ' + error.message);
          return true;
        },
      });
    } catch (error) {
      if (request !== playbackRequest || controller.signal.aborted) return;
      clearJellyfinElapsed();
      if (lighter && error.status === 409 && attempts < 4) {
        // Source availability changed between the two lookups. Return to the
        // original position once, with further version switches suppressed.
        if (!saverUnavailable) bandwidthSaver = true;
        wait('The lighter version is unavailable. Reopening the current version');
        return open(choices.conversion, choices.source, null, position);
      }
      // Some servers cannot transcode to the lower profile. Auto gets one
      // attempt at preferred quality without entering a downgrade loop.
      if (automatic && bandwidthSaver && !saverUnavailable && error.status === 415 && attempts < 4) {
        saverUnavailable = true;
        bandwidthSaver = reducedOnStall = false;
        wait('Trying preferred quality');
        return open(conversion, source, alternateSource, position, lighter);
      }
      if (attempts < 4 && tryAnother(alternateSource)) return;
      player.discardPreparedAudio();
      message(phase + ' · ' + error.message);
      screenEmpty.querySelector('strong').textContent = 'Press Play to retry';
    }

    function tryAnother(nextSource) {
      if (alternateTried || !Number.isInteger(nextSource)) return false;
      alternateTried = true;
      choices = alternateVersion(choices);
      void open(undefined, nextSource, null, position);
      return true;
    }
  }
}

function clearJellyfinElapsed() {
  theaterPanel.classList.remove('opening-source');
  clearInterval(jellyfinWaitTimer);
  jellyfinWaitTimer = undefined;
  $('#playback-elapsed').hidden = true;
}

function cancelJellyfinWait() {
  jellyfinLookup?.abort();
  jellyfinLookup = null;
  clearJellyfinElapsed();
}

function releaseJellyfinGrant(grant, progress) {
  if (grant) unreleasedJellyfinGrants.set(grant, progress);
  if (jellyfinRelease) return jellyfinRelease;
  if (!unreleasedJellyfinGrants.size) return Promise.resolve();
  jellyfinRelease = (async () => {
    try {
      for (const [pendingGrant, progress] of unreleasedJellyfinGrants) {
        try {
          const result = await jellyfinPost('release', { grant: pendingGrant, ...progress }, {
            keepalive: true, signal: AbortSignal.timeout(15_000),
          });
          watchSync.confirm(progress, result);
        } catch (error) {
          // Revoking the Jellyfin sign-in also revokes all of its stream grants.
          if (error.status !== 401 || error.message !== 'Sign in to Jellyfin.') throw error;
        }
        unreleasedJellyfinGrants.delete(pendingGrant);
      }
    } finally {
      jellyfinRelease = undefined;
    }
  })();
  return jellyfinRelease;
}

function releaseJellyfin(ended = false) {
  const grant = jellyfinGrant;
  if (grant) tracks.release();
  jellyfinGrant = undefined;
  return releaseJellyfinGrant(grant, grant ? watchSync.release(ended) : undefined);
}

function leaveJellyfin() {
  tracks.clear();
  movieZoom.hidden = true;
  movieZoom.value = '1';
  applyMovieZoom();
  cancelJellyfinWait();
  jellyfinItem = undefined;
  jellyfinResume = undefined;
  return releaseJellyfin();
}

function pauseJellyfin() {
  if (player.playing || playbackState === 'loading') void player.pause();
  player.discardPreparedAudio();
  return releaseJellyfin();
}

function suspendBackgroundPlayback() {
  ++playbackRequest;
  if (jellyfinItem) {
    cancelJellyfinWait();
    void pauseJellyfin().catch(() => {});
  } else if (youtube.session || youtube.sourceOwned) {
    youtube.suspendForPageHide();
  } else if (player.playing || playbackState === 'loading') {
    void player.pause();
  } else {
    player.discardPreparedAudio();
  }
}

function resumeVisibleBrowsing() {
  if (document.hidden) return;
  if (!$('#youtube').hidden) {
    if (resumeLibrary && !libraryRequest) void loadYouTubeLibrary(...resumeLibrary);
  } else if (!$('#library').hidden && !catalogueRequest) {
    if (resumeCatalogue) void browseJellyfin(...resumeCatalogue);
    else if (!catalogueLoaded) void browseJellyfin([]);
  }
}

function suspendBrowsing() {
  catalogueRequest?.abort();
  catalogueRequest = undefined;
  libraryRequest?.abort();
  libraryRequest = undefined;
}

document.addEventListener('visibilitychange', () => {
  syncArtworkActivity();
  if (document.hidden) {
    cancelJump();
    lastVideoTap = undefined;
    updateTimeline(player.position, player.duration);
    saveProgress(true);
    suspendBrowsing();
    if (!backgroundPlayback.checked) suspendBackgroundPlayback();
    else {
      player.wakeAudioScheduler?.();
      if (player.playing && jellyfinGrant) watchSync.tick(player.position, true);
    }
  } else {
    player.wakeVideoClock?.();
    player.syncOnDemandTime();
    player.recoverVideo?.(true);
    if (jellyfinItem) tracks.render(player.position);
    resumeVisibleBrowsing();
  }
});
window.addEventListener('pagehide', () => {
  rememberBeforeSwitch();
  syncArtworkActivity(true);
  // Navigation and bfcache entry still release server leases.
  suspendBrowsing();
  suspendBackgroundPlayback();
});
window.addEventListener('pageshow', () => {
  syncArtworkActivity();
  resumeVisibleBrowsing();
});

const artworkIcons = {
  folder: '<svg viewBox="0 0 24 24"><path d="M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18"/></svg>',
  episode: '<svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="14" rx="3"/><path d="M8 21h8m-6-13 5 3-5 3Z"/></svg>',
  movie: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 3v18M17 3v18M3 8h4m10 0h4M3 16h4m10 0h4M3 12h18"/></svg>',
};

function addJellyfinCards(grid, items, path) {
  for (const item of items) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'jf-card';
    const label = document.createElement('strong');
    label.textContent = item.name;
    label.dir = 'auto';
    const artwork = document.createElement('span');
    artwork.className = 'jf-artwork';
    const shade = [...item.name].reduce((value, char) => (value * 31 + char.codePointAt(0)) % 7, 0);
    artwork.dataset.shade = shade;
    artwork.setAttribute('aria-hidden', 'true');
    const symbol = item.folder ? 'folder' : item.type === 'Episode' ? 'episode' : 'movie';
    artwork.innerHTML = artworkIcons[symbol];
    card.append(artwork);
    if (item.image) {
      const image = document.createElement('img');
      image.onerror = () => image.remove();
      artwork.append(image);
      loadNearbyArtwork(image, () => { image.src = '/api/jellyfin/poster/' + encodeURIComponent(item.id); });
    }
    card.append(label);
    let episode = '';
    if (Number.isInteger(item.episode)) {
      episode = Number.isInteger(item.season) ? 'S' + item.season + ' E' + item.episode : 'Episode ' + item.episode;
    }
    const detail = item.type === 'Episode' ? [item.series, episode].filter(Boolean).join(' · ') : item.year;
    if (detail) {
      const meta = document.createElement('small');
      meta.dir = 'auto';
      meta.textContent = detail;
      card.append(meta);
    }
    if (item.folder) {
      card.onclick = () => {
        const parent = catalogueTrail[path.length];
        if (parent) {
          parent.scrollY = window.scrollY;
          parent.width = window.innerWidth;
        }
        return browseJellyfin([...path, item]);
      };
      grid.append(card);
      continue;
    }
    const wrap = withQueueActions(card, 'jellyfin', item);
    const update = (id, position, duration) => {
      if (id !== item.id) return;
      item.duration = duration;
      item.resumeAt = position >= 1 && position < duration ? position : 0;
      wrap.querySelector('.start-over').hidden = !item.resumeAt;
      artwork.querySelectorAll('.resume-position, progress').forEach(element => element.remove());
      card.removeAttribute('aria-label');
      card.removeAttribute('title');
      if (!item.resumeAt) return;
      const progress = document.createElement('progress');
      progress.max = duration;
      progress.value = position;
      const badge = document.createElement('span');
      badge.className = 'resume-position';
      badge.textContent = '▶ ' + fmt(position);
      artwork.append(badge, progress);
      card.title = 'Resume ' + item.name + ' at ' + fmt(position);
      card.setAttribute('aria-label', [item.name, detail, 'Resume at ' + fmt(position)].filter(Boolean).join(' · '));
    };
    resumeCards.set(card, update);
    update(item.id, item.resumeAt, item.duration);
    card.onclick = () => playJellyfin(item, item.resumeAt).catch(error => {
      $('#jf-status').textContent = error.message;
    });
    grid.append(wrap);
  }
}

function jellyfinShelf(title, items, path, className = '') {
  const section = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = title;
  const grid = document.createElement('div');
  grid.className = 'jf-grid ' + className;
  addJellyfinCards(grid, items, path);
  section.append(heading, grid);
  return section;
}

async function browseJellyfin(path, start = 0, search = '', restore = undefined) {
  resumeCatalogue = [path, start, search, restore];
  if (document.hidden) return;
  catalogueRequest?.abort();
  const request = catalogueRequest = new AbortController();
  const parent = path.at(-1);
  const status = $('#jf-status');
  const content = $('#jf-catalogue');
  const more = $('#jf-more');
  if (!start) {
    catalogueTrail.splice(path.length);
    catalogueLoaded = false;
    replaceArtworkCards(content);
    cataloguePath = path;
    catalogueSearch = search;
    catalogueOffset = null;
    $('#jf-catalogue-nav').hidden = !parent && !search;
    $('#jf-back').hidden = !parent || (path.length === 1 && !catalogueTrail[0]);
  }
  more.hidden = true;
  content.setAttribute('aria-busy', 'true');
  status.textContent = search ? 'Searching…' : 'Loading catalogue…';
  try {
    const route = search ? 'search?' + new URLSearchParams({ q: search, start }) :
      'catalogue' + (parent ? '?' + new URLSearchParams({ parent: parent.id, start }) : '?shelf=libraries');
    const data = restore ?? await api('/api/jellyfin/' + route + watchSync.query, { signal: request.signal });
    if (request.signal.aborted) return;
    catalogueLoaded = true;
    if (data.libraries) {
      if (data.libraries.length) content.append(jellyfinShelf('Libraries', data.libraries, [], 'jf-libraries'));
      if (data.continuing?.length) content.append(jellyfinShelf('Continue watching', data.continuing, [], 'jf-continuing'));
      if (data.items.length) content.append(jellyfinShelf('Recently added', data.items, []));
      if (data.shelf === 'libraries') {
        status.textContent = data.libraries.length ? '' : 'Loading recommendations…';
        content.setAttribute('aria-busy', 'false');
        // Start optional shelf requests together, after rendering libraries.
        const collections = data.libraries.find(item => item.collections);
        const shelves = collections ? ['collections', 'resume', 'latest'] : ['resume', 'latest'];
        // Fill the next free position as soon as a section is ready. A late
        // response can never insert a row above an existing touch target.
        await Promise.all(shelves.map(async shelf => {
          const query = shelf === 'collections' ? 'parent=' + encodeURIComponent(collections.id) : 'shelf=' + shelf;
          const result = await api('/api/jellyfin/catalogue?' + query + watchSync.query, {
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
          }).catch(() => null);
          if (request.signal.aborted || catalogueRequest !== request) return;
          const resume = shelf === 'resume';
          const items = resume ? result?.continuing : result?.items;
          if (!items?.length) return;
          const categories = shelf === 'collections';
          if (categories) {
            const order = new Map([['Still Running', 0], ['Classics', 1]]);
            items.sort((a, b) => (order.get(a.name) ?? 2) - (order.get(b.name) ?? 2));
          }
          content.append(categories
            ? jellyfinShelf('Browse collections', items, [collections], 'jf-libraries')
            : jellyfinShelf(resume ? 'Continue watching' : 'Recently added', items, [], resume ? 'jf-continuing' : ''));
          status.textContent = '';
        }));
        if (!request.signal.aborted && catalogueRequest === request && !content.childElementCount) {
          status.textContent = 'Nothing to show here.';
        }
        return;
      }
    } else if (search) {
      const items = data.items.map(item => ({
        id: item.Id, name: item.Name, type: item.Type, episode: item.IndexNumber,
        folder: item.Type === 'Series', resumeAt: item.resumeAt, duration: item.duration,
        year: item.ProductionYear, image: item.image, series: item.SeriesName, season: item.ParentIndexNumber,
      }));
      if (start) addJellyfinCards(content.querySelector('.jf-grid'), items, []);
      else content.append(jellyfinShelf('Results for “' + search + '”', items, []));
    } else if (start) {
      addJellyfinCards(content.querySelector('.jf-grid'), data.items, path);
    } else {
      content.append(jellyfinShelf(parent.name, data.items, path, parent.type === 'Season' ? 'jf-episodes' : ''));
    }
    if (parent || search) {
      if (start) {
        const current = catalogueTrail[path.length];
        current.items.push(...data.items);
        current.next = data.next;
      } else {
        catalogueTrail[path.length] = { query: search, items: data.items, next: data.next };
      }
    }
    catalogueOffset = data.next ?? null;
    more.hidden = catalogueOffset === null;
    status.textContent = (data.libraries?.length || data.continuing?.length || data.items.length || start) ? '' : search ? 'No matching titles.' : 'Nothing to show here.';
  } catch (error) {
    if (request.signal.aborted) return;
    status.textContent = error.message;
    if (!start) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Retry';
      retry.onclick = () => browseJellyfin(path, 0, search);
      status.append(' ', retry);
    }
    more.hidden = catalogueOffset === null;
  } finally {
    if (catalogueRequest === request) {
      content.setAttribute('aria-busy', 'false');
      catalogueRequest = undefined;
      resumeCatalogue = undefined;
    }
  }
}

$('#jf-back').onclick = async () => {
  const path = cataloguePath.slice(0, -1);
  const previous = catalogueTrail[path.length];
  if (!previous) return browseJellyfin(path);
  const selected = cataloguePath.at(-1).id;
  const index = previous.items.findIndex(item => (item.id ?? item.Id) === selected);
  if (previous.query) $('#jf-search input').value = previous.query;
  await browseJellyfin(path, 0, previous.query, previous);
  if (cataloguePath !== path) return;
  const card = $('#jf-catalogue').querySelectorAll('.jf-card')[index];
  card?.focus({ preventScroll: true });
  if (previous.width === window.innerWidth && previous.scrollY != null) window.scrollTo(0, previous.scrollY);
  else card?.scrollIntoView({ block: 'nearest' });
};
$('#jf-top').onclick = () => window.scrollTo(0, 0);
$('#jf-home').onclick = () => { $('#jf-search').reset(); return browseJellyfin([]); };
$('#jf-more').onclick = () => browseJellyfin(cataloguePath, catalogueOffset, catalogueSearch);
$('#jf-search').onsubmit = event => {
  event.preventDefault();
  const search = String(new FormData(event.currentTarget).get('q') || '').trim();
  void browseJellyfin([], 0, search);
};
const libraryTitles = {
  home: 'For you', subscriptions: 'Subscriptions', history: 'History',
  'watch-later': 'Watch later', liked: 'Liked videos', search: 'Search results',
};

async function loadYouTubeLibrary(view, query = '', refresh = false) {
  resumeLibrary = [view, query, refresh];
  if (document.hidden) return;
  libraryRequest?.abort();
  libraryView = { view, query };
  const status = $('#yt-library-status');
  const root = $('#yt-results');
  status.hidden = true;
  $('#yt-refresh').hidden = false;
  $('#yt-library-title').textContent = query ? 'Results for “' + query + '”' : libraryTitles[view];
  for (const button of document.querySelectorAll('[data-yt-view]')) {
    button.setAttribute('aria-pressed', String(button.dataset.ytView === view));
  }
  const book = view !== 'search';
  const cached = book && youtubeFeeds.get(view);
  if (cached && !refresh && Date.now() - cached.at < 120_000) {
    libraryRequest = undefined;
    resumeLibrary = undefined;
    root.setAttribute('aria-busy', 'false');
    renderYouTubeCards(cached.items, view);
    return;
  }
  const controller = libraryRequest = new AbortController();
  root.setAttribute('aria-busy', 'true');
  status.hidden = false;
  status.textContent = query ? 'Searching YouTube…' : 'Loading ' + libraryTitles[view].toLowerCase() + '…';
  if (!cached || !refresh) {
    replaceArtworkCards(root, ...Array.from({ length: 4 }, () => {
      const tile = document.createElement('span');
      tile.className = 'yt-placeholder';
      tile.setAttribute('aria-hidden', 'true');
      return tile;
    }));
  }
  const params = new URLSearchParams(query ? { view, q: query } : { view });
  try {
    if (signedInYoutube) {
      try {
        const operation = signedInFeedQueue.then(() => {
          controller.signal.throwIfAborted();
          // Firefox shares a control lock with capture. Let an issued request
          // finish before starting the next operation on that browser.
          return api('/api/youtube/library?' + params, { signal: AbortSignal.timeout(36_000) });
        });
        signedInFeedQueue = operation.catch(() => {});
        const data = await operation;
        if (controller.signal.aborted) return;
        if (!data.signedIn) throw new Error('The YouTube account on VM100 needs to sign in again.');
        if (data.account) $('#yt-account-name').textContent = 'Signed in as ' + data.account;
        if (book) youtubeFeeds.set(view, { items: data.items, at: Date.now() });
        renderYouTubeCards(data.items, view);
        status.hidden = true;
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (view !== 'search') throw error;
        status.textContent = 'Signed-in search is unavailable. Showing public results.';
      }
    }
    const data = await api('/api/youtube/search?' + new URLSearchParams({ q: query }), { signal: controller.signal });
    if (controller.signal.aborted) return;
    renderYouTubeCards(data.items, view);
    if (!signedInYoutube) status.hidden = true;
  } catch (error) {
    if (controller.signal.aborted) return;
    if (cached) renderYouTubeCards(cached.items, view);
    else replaceArtworkCards(root);
    status.textContent = error.message;
  } finally {
    if (libraryRequest === controller) {
      libraryRequest = undefined;
      resumeLibrary = undefined;
      root.setAttribute('aria-busy', 'false');
    }
  }
}
for (const button of document.querySelectorAll('[data-yt-view]')) {
  button.onclick = () => loadYouTubeLibrary(button.dataset.ytView);
}
$('#yt-refresh').onclick = () => {
  if (libraryView) void loadYouTubeLibrary(libraryView.view, libraryView.query, true);
};
$('#yt-search').onsubmit = event => {
  event.preventDefault();
  const query = String(new FormData(event.currentTarget).get('q') || '').trim();
  if (query) void loadYouTubeLibrary('search', query);
};
$('#toggle').onclick = async () => {
  nextEpisodeCheck?.abort();
  if (jellyfinWaitTimer) return;
  if (['starting', 'capture-starting'].includes(youtube.mode) || playbackState === 'loading') {
    message('Wait until playback is ready.');
    return;
  }
  if (youtube.mode === 'capture-paused') {
    player.prepareAudio();
    await youtube.toggleCapture();
    return;
  }
  if (youtube.mode === 'capture' && player.playing) {
    saveProgress(true);
    await youtube.toggleCapture();
    return;
  }
  if (jellyfinItem && !jellyfinGrant) {
    const position = player.url ? player.position : jellyfinRetryPosition;
    return player.ended ? playJellyfin(jellyfinItem) : playJellyfin(jellyfinItem, position, jellyfinResume, pendingQueue?.entry);
  }
  if (youtube.mode === 'failed' && youtube.session) {
    const { item, firefox, quality, position } = youtube.session;
    return playYouTube(item, { firefox, quality, position }, pendingQueue?.entry).catch(error => message(error.message));
  }
  if (!player.url) {
    message('Select a video to begin.');
    return;
  }
  if (jellyfinItem && player.playing) {
    const request = playbackRequest;
    try { await pauseJellyfin(); }
    catch (error) { if (request === playbackRequest) message(error.message); }
    return;
  }
  if (player.playing) return player.pause();
  if (playbackState === 'error') message('');
  if (!player.options?.browserAudio) player.prepareAudio();
  return player.resume();
};
$('#stop').onclick = async () => {
  rememberBeforeSwitch();
  const request = ++playbackRequest;
  const cleanup = leaveJellyfin().catch(error => error);
  setTheaterMode(false);
  message('');
  try {
    await youtube.stop();
    const cleanupError = await cleanup;
    if (request === playbackRequest && cleanupError) message(cleanupError.message);
  } catch (error) {
    if (request === playbackRequest) message(error.message);
  }
};
$('#switch-audio').onclick = () => {
  message('');
  void player.switchAudioOutput();
};
$('#skip-sponsors').onchange = event => {
  if (!event.target.checked && youtube.session) {
    youtube.disableSponsorSkips();
    player.disableSponsorSkips();
  }
};
seekControl.addEventListener('pointerdown', event => {
  if (event.isPrimary && event.button === 0 && !seekControl.disabled) {
    cancelJump();
    scrubbing = true;
  }
});
seekControl.addEventListener('input', () => {
  cancelJump();
  if (!player.duration || seekControl.disabled) return;
  const progress = Number(seekControl.value);
  showTimelinePosition(player.duration * progress / 1000, player.duration, progress);
});
window.addEventListener('pointerup', event => {
  if (!event.isPrimary || !scrubbing) return;
  scrubbing = false;
  showTheaterToolbar();
});
function cancelScrub() {
  if (!scrubbing) return;
  scrubbing = false;
  updateTimeline(player.position, player.duration);
  showTheaterToolbar();
}
window.addEventListener('pointercancel', cancelScrub);
window.addEventListener('blur', cancelScrub);
seekControl.addEventListener('blur', cancelScrub);
seekControl.onchange = event => {
  scrubbing = false;
  seekTo(player.duration * Number(event.target.value) / 1000);
};
function seekTo(seconds) {
  cancelJump();
  if (jellyfinWaitTimer || seekControl.disabled || !(player.duration > 0)) return;
  const position = Math.max(0, Math.min(player.duration, seconds));
  if (jellyfinItem && !jellyfinGrant && !player.paused && position < player.duration) void playJellyfin(jellyfinItem, position, jellyfinResume, pendingQueue?.entry);
  else void player.seek(position);
  showTheaterToolbar();
}
function cancelJump() {
  if (!pendingJump) return;
  clearTimeout(pendingJump.timer);
  pendingJump = undefined;
  delete videoScreen.dataset.jump;
}

function jumpBy(delta) {
  if (seekControl.disabled || scrubbing) return;
  if ((!jellyfinItem && youtube.mode !== 'direct') || !player.playing) return seekTo(player.position + delta);
  // A running seek reopens the decoder. Preview the whole burst before opening once.
  const origin = pendingJump?.origin ?? player.position;
  const target = Math.max(0, Math.min(player.duration, (pendingJump?.target ?? origin) + delta));
  cancelJump();
  showTheaterToolbar();
  if (Math.abs(target - origin) < 0.001) return updateTimeline(player.position, player.duration);
  const request = playbackRequest;
  pendingJump = { origin, target, timer: setTimeout(() => {
    cancelJump();
    if (request === playbackRequest) seekTo(target);
  }, 300) };
  const progress = Math.round(target / player.duration * 1000);
  seekControl.value = progress;
  showTimelinePosition(target, player.duration, progress);
  videoScreen.dataset.jump = (target > origin ? '+' : '−') + Math.round(Math.abs(target - origin)) + 's · ' + fmt(target);
}
jumpControls[0].onclick = () => jumpBy(-10);
jumpControls[1].onclick = () => jumpBy(10);
function showTheaterToolbar() {
  clearTimeout(toolbarTimer);
  theaterPanel.classList.remove('toolbar-hidden');
  if (theaterPanel.classList.contains('theater') && playbackState === 'playing' && !diagnosticsPanel.open) {
    toolbarTimer = setTimeout(() => {
      if (!scrubbing) theaterPanel.classList.add('toolbar-hidden');
    }, 4500);
  }
}

function setTheaterMode(enabled) {
  if (theaterPanel.classList.contains('theater') === enabled) return;
  lastVideoTap = undefined;
  if (enabled) {
    settings.close();
    const origin = queuePanel.open ? queuePanel : historyPanel.open ? historyPanel : null;
    theaterReturnFocus = origin?.querySelector('summary') ?? document.activeElement;
    queuePanel.open = historyPanel.open = false;
  } else trackPanel.close();
  theaterPanel.classList.toggle('theater', enabled);
  document.body.classList.toggle('theater-open', enabled);
  for (const element of document.querySelectorAll('.topbar, .library-panel, .playback-preference, #play-queue, footer')) {
    element.inert = enabled;
  }
  syncArtworkActivity();
  $('#theater').textContent = enabled ? 'Back to library' : 'Expand player';
  $('#theater').setAttribute('aria-pressed', String(enabled));
  showTheaterToolbar();
  if (enabled) $('#theater').focus({ preventScroll: true });
  else {
    diagnosticsPanel.open = false;
    const target = theaterReturnFocus?.isConnected && theaterReturnFocus.getClientRects().length
      ? theaterReturnFocus : $('nav button.active');
    target?.focus({ preventScroll: true });
  }
}

videoScreen.addEventListener('click', event => {
  if (!theaterPanel.classList.contains('theater')) return;
  showTheaterToolbar();
  if ((!jellyfinItem && youtube.mode !== 'direct') || seekControl.disabled || !event.detail) return;
  const bounds = videoScreen.getBoundingClientRect();
  const x = (event.clientX - bounds.left) / bounds.width;
  const side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0;
  const previous = lastVideoTap;
  lastVideoTap = undefined;
  if (!side) return;
  if (previous?.side === side && event.timeStamp - previous.time < 320 &&
      Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 72) {
    jumpBy(side * 10);
  } else {
    lastVideoTap = { side, time: event.timeStamp, x: event.clientX, y: event.clientY };
  }
});
theaterPanel.addEventListener('pointermove', event => {
  if (event.pointerType !== 'touch' && theaterPanel.classList.contains('toolbar-hidden')) showTheaterToolbar();
});
$('.player-toolbar').addEventListener('pointerdown', showTheaterToolbar);
$('#theater').onclick = () => setTheaterMode(!theaterPanel.classList.contains('theater'));
document.addEventListener('keydown', event => {
  if (trackPanel.open || settings.open) return;
  if (event.key === 'Escape') {
    queuePanel.open = historyPanel.open = false;
    setTheaterMode(false);
  }
  if (!theaterPanel.classList.contains('theater') || event.defaultPrevented ||
      event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
      event.target.closest('input, textarea, select, [contenteditable]')) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    if (seekControl.disabled || event.repeat) return;
    event.preventDefault();
    jumpBy(event.key === 'ArrowLeft' ? -10 : 10);
  }
});
$('#capabilities').textContent = `${window.isSecureContext ? 'Secure context' : 'Insecure context'} · ${window.VideoDecoder && window.AudioDecoder ? 'WebCodecs available' : 'WebCodecs unavailable'} · hardware decode unverified`;
void checkJellyfinSession(true);
