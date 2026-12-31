// Static shell only. Account, media and subtitle strings are inserted as text.
export const shell = `<header class="topbar">
  <div class="brand"><svg aria-hidden="true" viewBox="0 0 36 36"><path d="M18 2 34 18 18 34 2 18Z" fill="none" stroke="currentColor" stroke-width="3"/><path d="M15 11 25 18 15 25Z" fill="currentColor"/></svg><div><strong>OPENPLAY</strong><small>Enjoy while parked</small></div></div>
  <nav aria-label="Media source">
    <button data-tab="youtube" class="active" aria-pressed="true">YouTube</button>
    <button data-tab="jellyfin" aria-pressed="false">Jellyfin</button>
  </nav>
  <div class="search-slot">
    <form id="yt-search" class="search-form"><input type="search" name="q" maxlength="180" placeholder="Videos and creators" aria-label="Search YouTube" required><button>Search</button></form>
    <form id="jf-search" class="search-form" hidden><input type="search" name="q" maxlength="180" placeholder="Movies, series or episodes" aria-label="Search Jellyfin" required><button>Search</button></form>
  </div>
  <div class="tools">
<details class="listening" id="play-queue">
  <summary>Up next <span id="queue-count">0</span></summary>
  <div class="queue-popover"><div class="list-actions"><button id="queue-play">Play next now</button><button id="queue-clear">Clear queue</button>
    <label><input type="checkbox" id="next-episode"> Auto-play next Jellyfin episode</label></div>
  <div id="queue-rows"></div></div>
</details>
    <button id="settings-open" aria-haspopup="dialog" aria-label="Settings">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h5m5 0h8M3 17h10m5 0h3"/><circle cx="10.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/></svg><span>Settings</span>
    </button>
  </div>
</header>
<dialog id="settings" aria-labelledby="settings-title">
  <div class="dialog-heading"><h2 id="settings-title">Settings</h2><button data-close>Done</button></div>
  <div class="playback-preference">
  <label for="playback-quality">Playback quality</label>
  <select id="playback-quality" aria-describedby="playback-quality-caption">
    <option value="auto">Auto · YouTube</option>
    <option value="audio">Audio only · YouTube on demand</option>
    <option value="720p30" selected>720p preferred</option>
    <option value="480p30">480p bandwidth saver</option>
    <option value="720p15">720p · Firefox capture at 15 fps</option>
  </select>
  <small id="playback-quality-caption">Applies to the next stream you open.</small>
  <label class="background-option"><input id="background-playback" type="checkbox" checked> Background playback</label>
  <button id="playback-check" type="button" hidden>Run playback check</button>
  </div>
  <h3>Jellyfin</h3>
  <label class="option-row">Video quality<select id="jf-quality">
    <option value="inherit">Use playback quality</option><option value="auto">Auto · adapt to connection</option>
    <option value="720p30">720p preferred</option><option value="480p30">480p bandwidth saver</option>
  </select></label>
  <label class="option-row">Preferred audio<select id="jf-audio-language"></select></label>
  <label class="option-row">Preferred subtitles<select id="jf-sub-language"></select></label>
  <label class="check-row"><input type="checkbox" id="jf-sync" disabled> Sync watch progress with Jellyfin</label>
  <small id="sync-note" role="status">Sign in to choose cross-device resume.</small>
  <h3>YouTube</h3>
  <p id="yt-account-name" hidden>Signed-in YouTube library</p>
  <div class="yt-setting-list">
      <label id="yt-account-setting" class="capture-fullscreen-option" hidden><input type="checkbox" id="yt-account-playback"> Play in server Firefox</label>
      <label class="capture-fullscreen-option"><input type="checkbox" id="skip-sponsors"> Skip sponsor segments</label>
  </div>
  <p class="parking">Enjoy while parked</p>
</dialog>
<dialog id="track-panel" aria-labelledby="track-heading">
  <div class="dialog-heading"><h2 id="track-heading">Audio &amp; subtitles</h2><button data-close>Done</button></div>
  <label class="option-row">Audio track<select id="audio-track"></select></label>
  <label class="option-row">Subtitle track<select id="sub-track"></select></label>
  <p id="track-note" role="status"></p>
  <label class="option-row">Text size<select id="caption-size"><option value="0.8">Small</option><option value="1" selected>Medium</option><option value="1.3">Large</option><option value="1.6">Extra large</option></select></label>
  <label class="option-row">Text color<select id="caption-color"><option value="white">White</option><option value="yellow">Yellow</option><option value="cyan">Cyan</option></select></label>
  <label class="option-row">Background<select id="caption-bg"><option value="shade">Shaded</option><option value="black">Black</option><option value="clear">None</option></select></label>
  <div class="option-row"><label for="caption-delay">Subtitle delay</label><div class="delay">
    <button id="earlier" aria-label="Show subtitles earlier">−</button><output id="caption-delay">0.0 s</output>
    <button id="later" aria-label="Show subtitles later">+</button><button id="reset-delay">Reset</button></div></div>
  <small>Negative values show subtitles earlier. Changing audio reopens the stream at the current position.</small>
</dialog>
<main>
<div class="workspace"><div class="library-panel"><p id="queue-notice" role="status" hidden></p><section id="youtube">
  <div class="yt-navigation">
    <div id="yt-account" class="yt-tabs" role="group" aria-label="YouTube library" hidden>
      <button data-yt-view="home" aria-pressed="true">For you</button><button data-yt-view="subscriptions" aria-pressed="false">Subscriptions</button><button data-yt-view="history" aria-pressed="false">History</button><button data-yt-view="watch-later" aria-pressed="false">Watch later</button><button data-yt-view="liked" aria-pressed="false">Liked videos</button>
    </div>
    <button id="more-feeds" aria-label="Show more YouTube feeds" hidden>›</button>
    <details class="listening" id="local-history">
      <summary aria-label="On this device" title="On this device">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 1 3 6.7M3 5v7h6M12 7v6l3 2"/></svg><span>On this device</span>
      </summary>
      <div class="history-popover">
      <strong>On this device</strong>
      <div class="list-actions"><label><input type="checkbox" id="remember-history"> Remember YouTube progress</label>
    <button id="history-clear">Clear history</button></div>
      <div id="history-rows"></div>
      </div>
    </details>
    <button id="yt-refresh" aria-label="Refresh" hidden>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v6h-6M20 11a8 8 0 1 0-1 5"/></svg><span>Refresh</span>
    </button>
  </div>
  <section class="yt-feed" aria-labelledby="yt-library-title">
    <div class="yt-feed-heading"><h2 id="yt-library-title">Videos</h2></div>
    <p id="yt-library-status" role="status" hidden></p>
    <div id="yt-results" class="yt-grid" aria-busy="false">
      <button class="yt-empty welcome" type="button">
        <svg aria-hidden="true" viewBox="0 0 48 48"><circle cx="20" cy="20" r="14"/><path d="m31 31 11 11M17 14l9 6-9 6z"/></svg>
        <strong>Find a video</strong><span>Search by title, channel or topic</span>
      </button>
    </div>
  </section>
</section>
<section id="jellyfin" hidden>
  <div id="signin">
    <h2>Jellyfin</h2><p id="jf-signin-hint" role="status">Sign in to explore your library.</p>
    <button id="quick-connect" type="button">Quick Connect</button>
    <div id="quick-connect-status" role="status" hidden></div>
    <button id="quick-cancel" hidden>Cancel</button>
    <p>Already signed in on another device? Approve your Jellyfin code there. Browser pairing is separate.</p>
    <form id="login"><input name="username" placeholder="Username" aria-label="Jellyfin username" autocomplete="username" required>
      <input name="password" type="password" placeholder="Password" aria-label="Jellyfin password" autocomplete="current-password" required>
      <button>Sign in</button>
    </form>
  </div>
  <div id="library" hidden><div class="section-head"><h2>Your library</h2><button id="logout" class="secondary">Sign out</button></div>
<div id="jf-catalogue-nav" class="player-source-controls" hidden><button id="jf-back" type="button">← Back</button><button id="jf-home" type="button">All libraries</button><button id="jf-top" type="button" aria-label="Back to top">↑ Top</button></div><p id="jf-status" role="status"></p><div id="jf-catalogue"></div><button id="jf-more" class="secondary" hidden>Load more</button></div></section></div>
<section class="player-panel"><div class="player-top"><div><span class="eyebrow">NOW PLAYING</span><h2 id="title">Your screen is ready</h2></div><span id="state" class="state">Ready</span></div><div class="screen"><canvas aria-label="Video playback"></canvas>
  <div id="caption-layer" hidden dir="auto"></div>
  <div id="audio-poster" hidden><div class="record-art" aria-hidden="true">♫</div><strong></strong><span>Audio only</span></div>
  <div class="screen-empty" id="screen-empty"><div class="play-orb">▶</div><strong>Select a video to play</strong></div></div><div class="player-toolbar"><div id="player-source-controls" class="player-source-controls" hidden><span>YOUTUBE SOURCE</span><button id="player-source-back">−10 sec</button><button id="player-source-toggle">Play / pause source</button><button id="player-source-forward">+10 sec</button></div><div class="playback-timeline"><input id="seek" type="range" min="0" max="1000" value="0" aria-label="Seek video" disabled><span id="time">0:00 / 0:00</span><span id="playback-resolution" role="status" title="Video resolution" hidden></span></div><div class="controls">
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
  <button id="tracks" type="button" hidden aria-haspopup="dialog">Audio &amp; subtitles</button>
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
    <div><dt>Firefox source position</dt><dd data-metric="sourceTime">—</dd></div>
    <div><dt>Audio buffers with sound / scheduled</dt><dd data-metric="audioActivity">—</dd></div>
    <div><dt>Audio gaps over 10 ms · longest</dt><dd data-metric="audioGaps">—</dd></div>
  </dl>
  <p>Selection time includes source preparation and excludes the still preview. Decoder measurements reset when a stream opens. Frame wait includes reading and decoding. Request counts and header times cover decoder fetches only. They exclude native browser audio and download time after headers.</p>
  <button id="copy-playback-report" type="button" disabled>Copy playback report</button>
  <p id="playback-report-status" role="status"></p>
  <textarea id="playback-report" aria-label="Playback report" readonly hidden rows="7"></textarea>
</details><div id="playback-status"><span id="network-wait" role="status" hidden>Connection interrupted · waiting to reconnect…</span><div id="message" role="status"></div><span id="playback-elapsed" aria-hidden="true" hidden></span></div></div></section></div><footer><span class="footer-parked">Enjoy while parked</span><span id="capabilities"></span></footer></main>`;
