import './style.css';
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
$('#app').innerHTML = `<header class="topbar"><div class="brand"><span class="brandmark">◈</span><div><strong>OPENPLAY</strong></div></div><nav aria-label="Media source"><button data-tab="youtube" class="active" aria-pressed="true"><span>▶</span> YouTube</button><button data-tab="jellyfin" aria-pressed="false"><span>◉</span> Jellyfin</button></nav><span class="top-status">Enjoy while parked</span></header>
<main>
<div class="playback-preference">
  <label for="playback-quality">Playback quality</label>
  <select id="playback-quality" aria-describedby="playback-quality-caption">
    <option value="auto">Auto · YouTube</option>
    <option value="audio">Audio only · YouTube on demand</option>
    <option value="720p30" selected>720p preferred</option>
    <option value="480p30">480p bandwidth saver</option>
    <option value="720p15">720p · Firefox capture at 15 fps</option>
  </select>
  <small id="playback-quality-caption">Applies when a stream opens</small>
  <label class="background-option"><input id="background-playback" type="checkbox" checked> Background playback</label>
  <button id="playback-check" type="button" hidden>Run playback check</button>
</div>
<details class="listening" id="play-queue">
  <summary>Up next <span id="queue-count">0</span></summary>
  <div class="list-actions"><button id="queue-play">Play next now</button><button id="queue-clear">Clear queue</button>
    <label><input type="checkbox" id="next-episode"> Auto-play next Jellyfin episode</label></div>
  <div id="queue-rows"></div>
</details>
<div class="workspace"><div class="library-panel"><section id="youtube">
  <div class="yt-header">
    <div class="yt-identity"><h1>YouTube</h1><p id="yt-account-name" hidden>Signed-in YouTube library</p></div>
    <form id="yt-search" class="search-form"><input name="q" maxlength="180" placeholder="Search videos and creators" aria-label="Search YouTube" required><button>Search</button></form>
  </div>
  <div class="yt-navigation">
    <div id="yt-account" class="yt-tabs" role="group" aria-label="YouTube library" hidden>
      <button data-yt-view="home" aria-pressed="true">For you</button><button data-yt-view="subscriptions" aria-pressed="false">Subscriptions</button><button data-yt-view="history" aria-pressed="false">History</button><button data-yt-view="watch-later" aria-pressed="false">Watch later</button><button data-yt-view="liked" aria-pressed="false">Liked videos</button>
    </div>
    <details class="yt-settings"><summary>Playback settings</summary><div class="yt-setting-list">
      <label id="yt-account-setting" class="capture-fullscreen-option" hidden><input type="checkbox" id="yt-account-playback"> Play in server Firefox</label>
      <label class="capture-fullscreen-option"><input type="checkbox" id="skip-sponsors"> Skip sponsor segments</label>
    </div></details>
  </div>
  <details class="listening" id="local-history">
    <summary>Recently played on this browser</summary>
    <div class="list-actions"><label><input type="checkbox" id="remember-history"> Remember YouTube progress</label>
    <button id="history-clear">Clear history</button></div>
    <div id="history-rows"></div>
  </details>
  <p id="queue-notice" role="status" hidden></p>
  <section class="yt-feed" aria-labelledby="yt-library-title">
    <div class="yt-feed-heading"><h2 id="yt-library-title">Videos</h2><button id="yt-refresh" hidden>Refresh</button></div>
    <p id="yt-library-status" role="status" hidden></p>
    <div id="yt-results" class="yt-grid" aria-busy="false">
      <button class="yt-empty welcome" type="button">
        <svg aria-hidden="true" viewBox="0 0 48 48"><circle cx="20" cy="20" r="14"/><path d="m31 31 11 11M17 14l9 6-9 6z"/></svg>
        <strong>Find a video</strong><span>Search by title, channel or topic</span>
      </button>
    </div>
  </section>
</section>
<section id="jellyfin" hidden><div id="signin"><h2>Jellyfin</h2><p id="jf-signin-hint" role="status">Sign in to explore your library.</p><form id="login"><input name="username" placeholder="Username" aria-label="Jellyfin username" autocomplete="username" required><input name="password" type="password" placeholder="Password" aria-label="Jellyfin password" autocomplete="current-password" required><button>Sign in</button></form><div class="player-source-controls"><button id="quick-connect" class="secondary" type="button">Quick Connect</button></div><div id="quick-connect-status" role="status" hidden></div></div><div id="library" hidden><div class="section-head"><h2>Your library</h2><button id="logout" class="secondary">Sign out</button></div><form id="jf-search"><input name="q" maxlength="180" placeholder="Movies, series or episodes" aria-label="Search Jellyfin" required><button>Search</button></form><div id="jf-catalogue-nav" class="player-source-controls" hidden><button id="jf-back" type="button">← Back</button><button id="jf-home" type="button">All libraries</button><button id="jf-top" type="button" aria-label="Back to top">↑ Top</button></div><p id="jf-status" role="status"></p><div id="jf-catalogue"></div><button id="jf-more" class="secondary" hidden>Load more</button></div></section></div>
<section class="player-panel"><div class="player-top"><div><span class="eyebrow">NOW PLAYING</span><h2 id="title">Your screen is ready</h2></div><span id="state" class="state">Ready</span></div><div class="screen"><canvas aria-label="Video playback"></canvas><div class="screen-empty" id="screen-empty"><div class="play-orb">▶</div><strong>Select a video to play</strong></div></div><div class="player-toolbar"><div id="player-source-controls" class="player-source-controls" hidden><span>YOUTUBE SOURCE</span><button id="player-source-back">−10 sec</button><button id="player-source-toggle">Play / pause source</button><button id="player-source-forward">+10 sec</button></div><div class="playback-timeline"><input id="seek" type="range" min="0" max="1000" value="0" aria-label="Seek video" disabled><span id="time">0:00 / 0:00</span><span id="playback-resolution" role="status" title="Video resolution" hidden></span></div><div class="controls">
  <button id="skip-back" class="jump" aria-label="Back 10 seconds" disabled>−10<span>s</span></button>
  <button id="toggle" class="round" aria-label="Play or pause">▶</button>
  <button id="skip-forward" class="jump" aria-label="Forward 10 seconds" disabled>+10<span>s</span></button>
  <button id="stop" class="stop">Stop</button><button id="next-queued" class="stop" hidden>Next</button><button id="play-firefox" class="stop" hidden>Play via Firefox</button>
  <select id="movie-zoom" aria-label="Movie zoom" hidden>
    <option value="1">Zoom · Fit</option>
    <option value="1.1">Zoom 110%</option>
    <option value="1.2">Zoom 120%</option>
    <option value="1.3">Zoom 130%</option>
    <option value="1.4">Zoom 140%</option>
    <option value="1.5">Zoom 150%</option>
  </select>
  <button id="theater" class="stop" aria-pressed="false">Expand player</button></div><div id="audio-control" class="player-source-controls" hidden><button id="switch-audio">Use browser audio</button></div><details id="playback-diagnostics">
  <summary>Playback diagnostics</summary>
  <dl>
    <div><dt>Server revision</dt><dd data-metric="revision">—</dd></div>
    <div><dt>Playback route</dt><dd data-metric="route">—</dd></div>
    <div><dt>Selection to first timed frame</dt><dd data-metric="selection">—</dd></div>
    <div><dt>Source lookup and opening</dt><dd data-metric="lookup">—</dd></div>
    <div><dt>Firefox playback confirmation</dt><dd data-metric="confirmation">—</dd></div>
    <div><dt>Fullscreen and playlist preparation</dt><dd data-metric="playlist">—</dd></div>
    <div><dt>Initial capture reserve</dt><dd data-metric="reserve">—</dd></div>
    <div><dt>First frame after opening</dt><dd data-metric="firstFrame">—</dd></div>
    <div><dt>Canvas resolution</dt><dd data-metric="resolution">—</dd></div>
    <div><dt>Decoder preference</dt><dd data-metric="decoder">—</dd></div>
    <div><dt>Frames drawn</dt><dd data-metric="framesDrawn">—</dd></div>
    <div><dt>Late frames skipped</dt><dd data-metric="lateFrames">—</dd></div>
    <div><dt>Average canvas draw rate</dt><dd data-metric="drawRate">—</dd></div>
    <div><dt>Measured playback time</dt><dd data-metric="drawWindow">—</dd></div>
    <div><dt>Longest gap between draws</dt><dd data-metric="longestFrameGap">—</dd></div>
    <div><dt>Draw gaps of 250 ms or more</dt><dd data-metric="longFrameGaps">—</dd></div>
    <div><dt>Longest subsequent frame wait</dt><dd data-metric="frameWait">—</dd></div>
    <div><dt>Media requests</dt><dd data-metric="requests">—</dd></div>
    <div><dt>Failed requests</dt><dd data-metric="failedRequests">—</dd></div>
    <div><dt>Longest wait for headers</dt><dd data-metric="headerWait">—</dd></div>
    <div><dt>Audio ahead</dt><dd data-metric="audioAhead">—</dd></div>
  </dl>
  <p>Selection time includes source preparation and excludes the still preview. Decoder measurements reset when a stream opens. Frame wait includes reading and decoding. Request counts and header times cover decoder fetches only. They exclude native browser audio and download time after headers.</p>
  <button id="copy-playback-report" type="button" disabled>Copy playback report</button>
  <p id="playback-report-status" role="status"></p>
  <textarea id="playback-report" aria-label="Playback report" readonly hidden rows="7"></textarea>
</details><div id="playback-status"><span id="network-wait" role="status" hidden>Connection interrupted · waiting to reconnect…</span><div id="message" role="status"></div><span id="playback-elapsed" aria-hidden="true" hidden></span></div></div></section></div><footer><span class="footer-parked">Enjoy while parked</span><span id="capabilities"></span></footer></main>`;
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
const unreleasedJellyfinGrants = new Set();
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
  $('#jf-signin-hint').textContent = 'Sign in to explore your library.';
  $('#signin').hidden = !!user;
  $('#library').hidden = !user;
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
  check.promise = fetch('/api/jellyfin/me').then(res => {
    if (revision !== jellyfinAuthRevision) return;
    if (initial) {
      if (res.status === 404) $('nav [data-tab="jellyfin"]').hidden = true;
      else showAuth(res.ok);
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
    const notice = service === 'youtube' ? $('#queue-notice') : $('#jf-status');
    notice.hidden = false;
    notice.textContent = !ok ? 'Queue full · remove an item first.' :
      (next ? 'Playing next · ' : 'Queued · ') + (item.title || item.name);
    const text = notice.textContent;
    clearTimeout(queueNoticeTimer);
    queueNoticeTimer = setTimeout(() => { if (notice.textContent === text) notice.textContent = ''; }, 3000);
  }
  controls.append(action('Play next', () => add(true)), action('+ Queue', () => add(false)));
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
  const start = entry.service === 'youtube' ? playYouTube(entry.item)
    : playJellyfin(entry.item, entry.item.resumeAt || 0);
  pendingQueue = { request: playbackRequest, entry };
  return start;
}

async function finishSelection() {
  const request = playbackRequest;
  const episode = jellyfinItem;
  const session = youtube.session;
  if (!session && !episode) return;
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
  await releaseJellyfin().catch(() => {});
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
    if (item.uploader) {
      const channel = document.createElement('span');
      channel.className = 'yt-channel';
      channel.textContent = item.uploader;
      channel.dir = 'auto';
      button.append(channel);
    }
    if (item.metadata) {
      const metadata = document.createElement('span');
      metadata.className = 'yt-metadata';
      metadata.textContent = item.metadata;
      metadata.dir = 'auto';
      button.append(metadata);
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
  if (options.live) options = { ...options, backgroundEnabled: backgroundPlayback.checked };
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
      $('#yt-account').hidden = false;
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
    open: (item, position, skipSponsors, quality) => capturePost('control', {
      live: Boolean(item.live), skipSponsors, quality,
      action: 'open', videoId: item.id, title: item.title,
      ...(position >= 1 ? { startAt: Math.floor(position) } : {}),
    }),
    play: (videoId, position) => capturePost('control', {
      action: 'play', videoId,
      ...(position >= 1 ? { startAt: Math.floor(position) } : {}),
    }),
    stop: (lease, options) => capturePost('stop', lease ? { lease } : {}, options),
    control: (action, lease) => capturePost('control', { action, lease }),
    async start(videoId, signal, quality) {
      const { lease, tag } = await capturePost('start', { quality, videoId });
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

async function playYouTube(item, options = {}) {
  rememberBeforeSwitch();
  savedAt = -Infinity;
  requireBrowserPlayback(window);
  ++playbackRequest;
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
      await playJellyfin(jellyfinItem, position, { ...jellyfinResume, bandwidthSaver: true });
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
  if (item) playYouTube(item, { firefox: true, position }).catch(error => message(error.message));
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
  ++quickConnectRequest;
  $('#quick-connect-status').hidden = true;
  hint.textContent = 'Signing in…';
  try {
    await jellyfinPost('login', { username: data.get('username'), password: data.get('password') });
    form.reset();
    showAuth(true);
  } catch (error) {
    form.elements.password.value = '';
    hint.textContent = error.message;
    form.elements.password.focus();
  } finally {
    submit.disabled = false;
    $('#quick-connect').disabled = false;
  }
});
let quickConnectRequest = 0;
function jellyfinPost(path, body, options = {}) {
  return api('/api/jellyfin/' + path, {
    ...options, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

$('#quick-connect').onclick = async () => {
  const request = ++quickConnectRequest;
  const status = $('#quick-connect-status');
  const button = $('#quick-connect');
  button.textContent = 'Get a new code';
  status.hidden = false;
  status.textContent = 'Requesting a code…';
  try {
    const challenge = await jellyfinPost('quick-connect/start', {});
    if (request !== quickConnectRequest) return;
    status.textContent = `Enter code ${challenge.code} in Settings → Quick Connect on a device already signed in to Jellyfin.`;
    const deadline = Date.now() + challenge.expiresIn * 1000;
    while (request === quickConnectRequest && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2500));
      if (request !== quickConnectRequest) return;
      const result = await jellyfinPost('quick-connect/poll', { handle: challenge.handle });
      if (request !== quickConnectRequest) return;
      if (result.user) {
        status.hidden = true;
        status.textContent = '';
        button.textContent = 'Quick Connect';
        showAuth(true);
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

async function playJellyfin(item, startAt = 0, resume) {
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
  const controller = jellyfinLookup = new AbortController();
  const started = performance.now();
  let bandwidthSaver = resume?.bandwidthSaver ?? (qualitySelect.value === '480p30');
  let reducedOnStall = resume?.reducedOnStall ?? false;
  let alternateTried = false;
  let renewed = false;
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

  async function open(conversion, source = 0, alternateSource = null, position = startAt) {
    if (request !== playbackRequest) return;
    attempts++;
    jellyfinRetryPosition = position;
    if (conversion) wait('Requesting ' + conversion.toUpperCase() + ' audio from Jellyfin');
    else if (source) wait('Trying another Jellyfin source');
    try {
      await releaseJellyfinGrant();
      if (request !== playbackRequest) return;
      const query = new URLSearchParams({ source });
      if (conversion) query.set('conversion', conversion);
      if (bandwidthSaver) query.set('quality', '480');
      const media = await api('/api/jellyfin/playback/' + encodeURIComponent(item.id) + '?' + query, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(75_000)]),
      });
      if (request !== playbackRequest) {
        void releaseJellyfinGrant(media.grant).catch(() => {});
        return;
      }
      jellyfinGrant = media.grant;
      // A different edition may be shorter than Jellyfin's stored resume point.
      if (media.duration > 0 && position >= media.duration) {
        position = 0;
        jellyfinRetryPosition = 0;
      }
      jellyfinResume = {
        bandwidthSaver, reducedOnStall, conversion, source: media.sourceIndex,
        alternateSource: media.nextSource ?? alternateSource,
      };
      let played = false;
      const canReduceQuality = !bandwidthSaver &&
        (media.serverTranscoding || media.sourceHeight > 480 || media.sourceBitrate > 2_100_000);
      begin(item.name, media.streamUrl, {
        startup: { selectedAt: started, lookupMs: performance.now() - started,
          route: media.serverTranscoding ? 'Jellyfin · converted' : 'Jellyfin · direct' },
        duration: media.duration, startAt: position, startupMs: 75_000, preserveAudioOnError: true,
        adaptOnLateFrames: canReduceQuality,
        fetchFn: fetchJellyfinMedia,
        onPlaybackStage(stage) {
          if (request !== playbackRequest) return;
          if (stage === 'playing') {
            const wasPlaying = played;
            played = true;
            clearJellyfinElapsed();
            message(wasPlaying ? '' : reducedOnStall ? 'Playing · 480p bandwidth saver' :
              'Playing · ' + (media.serverTranscoding ? 'Jellyfin converted stream' : 'Jellyfin direct stream'));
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
          if (error.code === 'PLAYBACK_MEDIA_STALLED' && played && canReduceQuality && attempts < 4) {
            bandwidthSaver = reducedOnStall = true;
            const position = player.position;
            wait('Switching Jellyfin to 480p bandwidth saver');
            void releasing.then(() => open(conversion, media.sourceIndex, media.nextSource ?? alternateSource, position)).catch(failure => {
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
      if (attempts < 4 && tryAnother(alternateSource)) return;
      player.discardPreparedAudio();
      message(phase + ' · ' + error.message);
      screenEmpty.querySelector('strong').textContent = 'Press Play to retry';
    }

    function tryAnother(nextSource) {
      if (alternateTried || !Number.isInteger(nextSource)) return false;
      alternateTried = true;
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

function releaseJellyfinGrant(grant) {
  if (grant) unreleasedJellyfinGrants.add(grant);
  if (jellyfinRelease) return jellyfinRelease;
  if (!unreleasedJellyfinGrants.size) return Promise.resolve();
  jellyfinRelease = (async () => {
    try {
      for (const pendingGrant of unreleasedJellyfinGrants) {
        try {
          await jellyfinPost('release', { grant: pendingGrant }, { keepalive: true, signal: AbortSignal.timeout(15_000) });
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

function releaseJellyfin() {
  const grant = jellyfinGrant;
  jellyfinGrant = undefined;
  return releaseJellyfinGrant(grant);
}

function leaveJellyfin() {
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
  } else resumeVisibleBrowsing();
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
    const resumeAt = item.resumeAt > 0 && item.resumeAt < item.duration ? item.resumeAt : 0;
    if (resumeAt) {
      const progress = document.createElement('progress');
      progress.max = item.duration;
      progress.value = resumeAt;
      const position = document.createElement('span');
      position.className = 'resume-position';
      position.textContent = '▶ ' + fmt(resumeAt);
      artwork.append(position, progress);
      card.title = 'Resume ' + item.name + ' at ' + fmt(resumeAt);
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
    if (resumeAt) {
      card.setAttribute('aria-label', [item.name, detail, 'Resume at ' + fmt(resumeAt)].filter(Boolean).join(' · '));
    }
    card.onclick = () => item.folder ? browseJellyfin([...path, item]) : playJellyfin(item, resumeAt).catch(error => {
      $('#jf-status').textContent = error.message;
    });
    grid.append(item.folder ? card : withQueueActions(card, 'jellyfin', item));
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
    const data = restore ?? await api('/api/jellyfin/' + route, { signal: request.signal });
    if (request.signal.aborted) return;
    catalogueLoaded = true;
    if (data.libraries) {
      if (data.libraries.length) content.append(jellyfinShelf('Libraries', data.libraries, [], 'jf-libraries'));
      if (data.continuing?.length) content.append(jellyfinShelf('Continue watching', data.continuing, [], 'jf-continuing'));
      if (data.items.length) content.append(jellyfinShelf('Recently added', data.items, []));
      if (data.shelf === 'libraries') {
        status.textContent = data.libraries.length ? '' : 'Loading recommendations…';
        content.setAttribute('aria-busy', 'false');
        // Render each optional shelf when ready, keeping the order stable.
        const collections = data.libraries.find(item => item.collections);
        const shelves = collections ? ['resume', 'collections', 'latest'] : ['resume', 'latest'];
        await Promise.all(shelves.map(async shelf => {
          const slot = document.createElement('div');
          content.append(slot);
          try {
            const categories = shelf === 'collections';
            const query = categories ? 'parent=' + encodeURIComponent(collections.id) : 'shelf=' + shelf;
            const result = await api('/api/jellyfin/catalogue?' + query, { signal: request.signal });
            if (request.signal.aborted || catalogueRequest !== request) return;
            const resume = shelf === 'resume';
            const items = resume ? result.continuing : result.items;
            if (categories && items?.length) {
              const order = new Map([['Still Running', 0], ['Classics', 1]]);
              items.sort((a, b) => (order.get(a.name) ?? 2) - (order.get(b.name) ?? 2));
            }
            if (items?.length) {
              slot.replaceWith(categories
                ? jellyfinShelf('Browse collections', items, [collections], 'jf-libraries')
                : jellyfinShelf(resume ? 'Continue watching' : 'Recently added', items, [],
                  resume ? 'jf-continuing' : ''));
              status.textContent = '';
            } else slot.remove();
          } catch { slot.remove(); }
        }));
        if (!request.signal.aborted && catalogueRequest === request && !content.childElementCount) {
          status.textContent = 'Nothing to show here.';
        }
        return;
      }
    } else if (search) {
      const items = data.items.map(item => ({
        id: item.Id, name: item.Name, type: item.Type, episode: item.IndexNumber,
        folder: item.Type === 'Series',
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
  $('#jf-catalogue').querySelectorAll('.jf-card')[index]?.focus();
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
    return player.ended ? playJellyfin(jellyfinItem) : playJellyfin(jellyfinItem, position, jellyfinResume);
  }
  if (youtube.mode === 'failed' && youtube.session) {
    const { item, firefox, quality, position } = youtube.session;
    return playYouTube(item, { firefox, quality, position }).catch(error => message(error.message));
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
  if (jellyfinItem && !jellyfinGrant && !player.paused && position < player.duration) void playJellyfin(jellyfinItem, position, jellyfinResume);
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
  if (youtube.mode !== 'direct' || !player.playing) return seekTo(player.position + delta);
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
  if (enabled) theaterReturnFocus = document.activeElement;
  theaterPanel.classList.toggle('theater', enabled);
  document.body.classList.toggle('theater-open', enabled);
  for (const element of document.querySelectorAll('.topbar, .library-panel, .playback-preference, footer')) {
    element.inert = enabled;
  }
  syncArtworkActivity();
  $('#theater').textContent = enabled ? 'Back to library' : 'Expand player';
  $('#theater').setAttribute('aria-pressed', String(enabled));
  showTheaterToolbar();
  if (enabled) $('#theater').focus({ preventScroll: true });
  else {
    diagnosticsPanel.open = false;
    theaterReturnFocus?.focus({ preventScroll: true });
  }
}

videoScreen.addEventListener('click', event => {
  if (!theaterPanel.classList.contains('theater')) return;
  showTheaterToolbar();
  if (youtube.mode !== 'direct' || seekControl.disabled || !event.detail) return;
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
  if (event.key === 'Escape') setTheaterMode(false);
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
