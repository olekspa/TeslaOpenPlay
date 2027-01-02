# TeslaOpenPlay

TeslaOpenPlay is a self-hosted, touch-friendly media browser for watching while "parked". It brings YouTube search and Jellyfin browsing together in a web app that draws video on a canvas with WebCodecs and supports Web Audio playback.

In the expanded Jellyfin player, tap the picture to show the controls and select **Zoom · Fit**. Try **110%** or **120%** to reduce the black bars on a widescreen movie. Zoom crops the picture evenly around the center. Burned-in text near the edges may be cropped. OpenPlay’s separate text subtitle layer stays within the screen. Choose **Fit** to restore the full frame. Each new title starts at Fit.

## Run locally

Jellyfin's **Collections** view groups related series without duplicating episodes. OpenPlay shows collection shortcuts alongside the library shelves. Series search results open seasons. On servers with the optional Gelato catalog adapter, series queries also go to Cinemeta for title discovery. Use the Jellyfin `local:` prefix for a library-only search. The optional server-side scripts in `tools/` are separate from the browser build.

Install Node.js 22.12 or later and Python 3.12 or later. From the repository root, run `npm ci` and then set up Python for your platform.

Linux and macOS

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-youtube.txt
```

Windows PowerShell

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-youtube.txt
```

Run `npm run dev` and open the local development page. Set `JELLYFIN_URL` in the shell before starting if Jellyfin is on another machine. The default is `http://127.0.0.1:8096`. Jellyfin supports password sign-in and Quick Connect. OpenPlay configures yt-dlp to use Node.js for YouTube extraction. The Python requirements include yt-dlp's EJS package. [Local development page](http://127.0.0.1:5173) · [yt-dlp runtime and EJS setup](https://github.com/yt-dlp/yt-dlp/wiki/EJS)

```sh
npm test
python -m unittest discover -s test
npm run build
npm start
```

The built app listens at `http://127.0.0.1:8787` by default. The configuration template lists environment variables. Export them from your shell or use a Node environment-file launcher. Keep real credentials in your runtime or Jellyfin account.

## Run the production container

```sh
docker build --pull --tag tesla-open-play .
docker run --rm --init --read-only --tmpfs /tmp -p 127.0.0.1:8787:8787 tesla-open-play
```

Open [the local app](http://127.0.0.1:8787). For Jellyfin, pass `-e JELLYFIN_URL=...` before the image name, using an address reachable from inside the container. If both apps run in Docker, connect them to the same Docker network and use Jellyfin's service name. On Docker Desktop, `http://host.docker.internal:8096` reaches a Jellyfin server on the host.

The container includes direct YouTube and Jellyfin playback support, serves a prebuilt frontend, and runs as an unprivileged user. The experimental Firefox capture adapter uses the separate Linux setup described below.

## Playback paths

Starting a different source in the same OpenPlay tab stops the current player and waits for Jellyfin or Firefox cleanup before opening the next stream. If the server cannot confirm cleanup, OpenPlay reports it before opening another source.

Jellyfin search includes movies and episodes. Use **Load more** to continue the same search. Episode cards show the series, season and episode when available. If a source lookup fails before playback starts, press **Play** to retry the selected title. **Stop** clears the selection.

**Up next** holds up to 50 items. Use **Play next** to move a video to the front or **+ Queue** to append it. The queue takes priority over the next Jellyfin episode. Automatic episode playback starts enabled and can be switched off in **Up next**. Jellyfin entries last only in this tab and clear on sign-out.

This browser stores YouTube queue entries and the last 40 non-live videos with their resume positions. Anyone using the same browser profile on the same site can see them. Clear the queue and history separately, or turn off history to erase saved positions and stop recording them. A failed offline media read waits up to eight seconds for the network before retrying once. A working LAN stream keeps running even if the browser reports being offline.

**Continue watching** reads up to six saved positions from Jellyfin. Tap the card to resume or **Start over** to begin at zero. With sync off, regular library and search cards start at the beginning. The library opens first. Collections, Continue watching and Recently added appear as each is ready. A late section goes below the existing cards so it cannot move a touch target. OpenPlay checks older folders with Jellyfin again when they have left the session cache.

**Settings → Jellyfin → Sync watch progress with Jellyfin** is off by default for each account in this browser. When enabled, library and search cards also show available resume positions. OpenPlay starts reporting on the first timed frame, updates about every ten seconds and sends the last position when releasing the stream on pause, stop, a title change or page exit. A natural end reports the full duration. Jellyfin applies its own resume and watched thresholds. Progress reports are best effort. Network or server failures can leave another device showing an older position. No offline watch-history journal is stored.

Choose preferred audio and subtitle languages in **Settings → Jellyfin**. New browser profiles prefer Russian audio. A saved language or **Jellyfin default** takes priority. OpenPlay checks audio tracks across playable versions, including regional tags such as `ru-RU`. Subtitle metadata has no effect on this choice. When a file moves within the source list, the player uses its opaque version reference and rechecks the track language. If that version disappears, it looks for another match.

In the expanded player, use **Audio & subtitles** to pick a different track, turn subtitles off, change text size, color or background, or adjust timing in 0.1-second steps. Changing audio reopens at the current position. While paused the change waits for Play. OpenPlay displays plain text from Jellyfin’s WebVTT conversion, up to 2 MiB per track. Image subtitles such as PGS, custom ASS positioning and server burn-in controls are unavailable. A missing or failed text track leaves video playback running.

The header keeps source selection, search, **Up next** and **Settings** available while browsing. **On this device** opens local YouTube history. The signed-in **History** feed comes from the server account.

Use **−10s** and **+10s** in the expanded player, or the left and right arrow keys when the timeline is unfocused. For Jellyfin and direct YouTube video you can also double-tap either side of the picture. Rapid taps combine into a single seek. With playback paused you can move to a new position before pressing **Play**. **Back to library** keeps a compact player within reach as you browse. **Expand player** brings back the timeline and diagnostics.

OpenPlay allows two concurrent Jellyfin source lookups and reads up to 12 MiB per lookup. An additional request gets a busy message and can be retried with **Play**. Media ranges and segments for current streams do not use lookup slots. These limits apply to this app only.

Pause releases Jellyfin's stream and any active transcode. Play opens a fresh stream at the current position. Background playback is on by default for YouTube and Jellyfin. Switching tabs keeps audio and playback running including canvas updates while the browser allows them. The player aims to queue 12 seconds of on-demand audio while hidden. In the foreground it normally queues two seconds. With background playback on, public Jellyfin transcodes keep ten seconds ready to cover slow segment transfers. Seeking or resuming a converted stream buffers up to ten seconds of audio on the public route and four seconds elsewhere. This can add a short wait before playback resumes. Turn off **Settings → Background playback** to pause when hidden. This preference is saved per browser. Closing or leaving the page still releases playback. The browser or operating system can suspend a background tab. For established Firefox capture, OpenPlay requests a stop using the lease for that selection. If a background stop fails and the browser returns, the next selection waits while OpenPlay retries that same lease. The adapter ignores stale leases and still stops an abandoned capture when its media lease expires.

- **YouTube** uses yt-dlp for search and stream negotiation. Direct playback selects compatible media, proxies byte ranges through short-lived same-origin URLs, and can use SponsorBlock as a source of skip intervals. Upstream restrictions can prevent playback for individual titles.

Public YouTube search and direct playback each allow one active lookup. The playback limit includes media checks, and disconnecting cancels work tied to that request. The optional Docker extractor requires `flock` and GNU `timeout` inside the container to limit work if the Docker client disconnects.

The direct YouTube selector keeps a distinct 480p alternative when YouTube lists many 720p variants. Among otherwise comparable formats, it prefers estimated bitrates within 4 Mb/s in preferred mode or 2.1 Mb/s in bandwidth saver. These figures guide selection because YouTube bitrate metadata is approximate and some titles only offer higher-bitrate compatible formats.
- **Settings → Jellyfin → Video quality** follows the shared playback quality by default. Choose **Auto** to use connection hints and a two-minute per-tab memory of congestion. During foreground HLS playback, two slow segment transfers with less than 1.15 seconds of scheduled audio can trigger an early 480p restart. Audio and video may pause briefly during this transition. If the server rejects the lower profile as unsupported, Auto tries preferred quality once. New selections can try 720p again after the cooldown. A manual Jellyfin setting overrides the shared quality selection.
- **Auto · YouTube** starts at 480p when the browser reports data saver, a slow mobile connection, or a recent playback stall. Otherwise it starts at 720p preferred. A sustained stall can trigger a 480p restart for prerecorded content. Auto retries higher quality on a later selection after a two-minute cooldown.
- **Audio only · YouTube on demand** uses a separate AAC track and skips video downloads and Firefox. Live titles and titles without compatible audio cannot use this setting. With the default Jellyfin setting, both YouTube-specific modes leave Jellyfin at preferred quality.
- **Background playback** keeps the full Firefox reserve (10 seconds on the public Funnel endpoint, 4 seconds elsewhere). With background playback off, a healthy foreground capture lasting over a minute can shorten the next start by two seconds. The two-segment readiness check remains in place. A preview appears before the audio clock starts.
- **Firefox resume** uses consumed audio and recent source samples for pause, recovery and retry. Firefox can be ahead of the viewer. The estimate can vary around source jumps, sponsor skips and stalls. Live streams reopen the selected broadcast. On an explicit watch-page error, the monitor allows two consecutive reloads, checks the outcome of the last one and limits the selection to four reloads in total. Two advancing samples reset the consecutive count. A pending reload has 30 seconds to show progress.
- **Playback quality** is saved per browser and applies when a stream opens. **720p preferred** seeks a compatible source of at least 480p and asks Jellyfin for up to 1280 × 720 with a 4 Mb/s encoding budget. **480p bandwidth saver** limits direct YouTube to 480p, selects 480p30 for Firefox capture, and asks Jellyfin for up to 854 × 480 with a 2.1 Mb/s encoding budget. Jellyfin can direct-play compatible files within the selected limits. Preferred mode accepts Jellyfin's direct-play decision when source metadata is missing. OpenPlay identifies a lower-resolution YouTube fallback when the preferred formats are unavailable. A low-resolution source can still contain less detail than the capture canvas.
- **Jellyfin** keeps access tokens on the server. Local files can direct-play when the client supports their tracks. Jellyfin can also prepare HLS, subject to its server configuration, the selected source, and the browser's codec support. OpenPlay releases the stream when playback stops or finishes and requests cleanup of any associated HLS encoding. Direct-play and HLS grants also expire after five minutes without an active media read by default, and OpenPlay tries once to reopen a missing stream at the last playback position. Replay opens a new stream.
- **Experimental Firefox capture** requires a dedicated Linux browser container, X11, PulseAudio, and an Intel VA-API device. Run the loopback adapter with `OPENPLAY_VM_LOCAL=1` on the capture host. For an SSH-connected adapter, configure an OpenSSH host alias named `openplay-capture` or set `OPENPLAY_CAPTURE_SSH_TARGET`. Enable app access with `OPENPLAY_LOCAL_CAPTURE=1` on the Node server. The adapter uses a dedicated Firefox session, so reserve that browser profile for OpenPlay. Playback controls can interrupt a signed-in library refresh and wait for its temporary tab to close before using Firefox. Each capture writes a separate rolling HLS window in shared memory. The adapter serves only the active run. The capture supervisor handles stop requests, escalates if its encoder does not exit, and releases that run's files.

## Access and support

The development server and capture adapter are designed for loopback. For remote use, put the app behind an authenticated HTTPS proxy, set `COOKIE_SECURE=true`, and keep the app and adapter behind the proxy. HTTPS and browser-supported WebCodecs are required outside loopback. The gateway examples include private tailnet and experimental public-edge configurations. The tailnet identity gateway requires a trusted Tailscale Serve proxy.

On VM-local installations, **Play in server Firefox** uses Firefox's built-in media playback for compatible prerecorded titles. Update `firefox_relay.py`, `firefox_native.py`, `vm_capture_reader.py` and `capture_proxy.py` together. The helper protocols use tagged range responses and binary capture packets. The relay reads the selected media from the app on 127.0.0.1:18787, and passes bounded ranges over Docker standard I/O to a temporary loopback page inside the browser container. The page keeps audio and video synchronized. Firefox still performs playback and the client receives the existing fullscreen capture. Live titles and unsuccessful source lookups use the signed-in YouTube page. The local player does not update the YouTube site's watch history, and site-specific extensions do not run on it. Sponsor skipping uses the app's segment lookup when enabled.

For a systemd-managed Firefox capture adapter, set `KillMode=mixed` and allow at least 60 seconds for shutdown. This lets the adapter receive SIGTERM and stop its active capture through the supervisor before systemd terminates leftover subprocesses.

On Unix, set `OPENPLAY_SESSION_DIRECTORY` to an existing private directory owned by the app user (mode `0700`) to preserve Jellyfin sign-ins across app restarts. Use one app instance per directory and a separate directory for each Jellyfin server. For a container, mount a directory owned by the container's app user and pass the absolute mount path. The state file is mode `0600` and contains Jellyfin access tokens, so treat it as credential data. Browser session cookies stay opaque and sign out removes the stored session. Playback grants are recreated as needed. When the setting is omitted, restarting OpenPlay clears its sign-ins.

Production builds include precompressed Brotli and gzip variants of the JavaScript and CSS bundles. Keep the variant files with `dist/` when deploying. The app and included gateways negotiate them through `Accept-Encoding`, with an uncompressed option for older clients.

The decoder bundle loads after you select a video. It can download while the server finds the stream, so the library can stay lightweight while you browse.

Direct YouTube playback prefers explicitly marked original audio, including numbered AAC tracks. Compatible split players can use an original Opus track if the AAC tracks fail. When file playback is unavailable, OpenPlay checks for an on-demand H.264 HLS video and matching audio before opening Firefox. The server accepts only complete, unencrypted media playlists from the YouTube CDN. It rewrites them to short-lived local handles and keeps signed URLs on the server. The Firefox relay still requires range-readable media files. Firefox requests a labelled original when its player exposes the necessary controls. Audio selection is best effort. Successful media reads extend OpenPlay's 45-minute idle expiry. Upstream YouTube URLs can still expire independently.

When background playback is enabled, native audio events and Web Audio completions can wake a delayed video clock. On return, a direct YouTube picture more than a second behind can restart at the current audio position while sound continues. If hardware decoding fails, the player retries video once with the browser's default decoder while retaining queued audio. If sustained foreground trouble leads to an unavailable 480p downgrade, the player retries the existing stream once. A browser that completely suspends the page can still interrupt playback.

If Firefox reports a playback error on a prerecorded title, OpenPlay opens the direct tracks and reads media near the resume point while capture still plays. The server can recheck the relay's files or the two playlist references from a failed lookup for up to five minutes. A successful switch keeps up to 2.5 seconds of already scheduled audio before the last confirmed source position, then continues on the same audio clock. Pause remains available during that interval. If the new decoder takes longer, the player shows loading when the queued sound runs out. If preparation fails, the existing capture keeps its bounded retries. Silence by itself never triggers a switch.

The playback report also includes media request counts, failed requests and the longest time spent waiting for response headers. These cover decoder fetches, excluding native browser audio. A long wait may include server preparation time. It does not measure download speed.

Desktop Chromium and synthetic media are used for development verification. Tesla compatibility, physical audio synchronization, and live media integrations depend on the car firmware, network, and server configuration.

To run the same browser smoke check as Ubuntu CI, start OpenPlay with the playback-check fixtures and run `npm run test:browser -- http://127.0.0.1:8787` with Google Chrome installed. The check plays both resolutions in the real browser and verifies Web Audio, pause, and the copyable playback diagnostics.

Use a disposable Chrome profile to verify a real tab switch with the local playback fixtures. The Jellyfin and YouTube commands simulate service endpoints while decoding real local HLS. The timer test delays callbacks for four seconds during playback. The capture test uses a growing playlist and a simulated lease. None of these commands needs a live account. Set `CHROME_PATH` to the Chrome executable outside the default Windows installation. Omit `--headless` to test window minimization instead.

```sh
node test/background-playback.mjs http://127.0.0.1:8787 --headless
node test/background-playback.mjs http://127.0.0.1:8787 --headless --jellyfin-fixture
node test/background-playback.mjs http://127.0.0.1:8787 --headless --jellyfin-fixture --public-reserve --delay-timers
node test/background-playback.mjs http://127.0.0.1:8787 --headless --youtube-fixture --delay-timers
node test/background-playback.mjs http://127.0.0.1:8787 --headless --split-fixture
node test/background-playback.mjs http://127.0.0.1:8787 --headless --capture-fixture
node test/background-playback.mjs http://127.0.0.1:8787 --headless --handoff-fixture
```

The public reserve check needs OpenSSL on PATH. A temporary loopback TLS listener and a mapping inside the disposable Chrome profile exercise the public buffering policy after a seek. The test checks for ten seconds of queued audio before the tab switch. All hidden-tab fixtures require continued decoded test tones, canvas progress, no scheduling gap over 10 ms and new audio on return. The clip contains a short tone every five seconds. Allow time for the queued audio to drain before judging foreground recovery.

When browser timers run late in a hidden tab, completed Web Audio buffers can wake the video and audio schedulers. The delayed-timer checks also require video frames during the four-second delay itself. Returning to the tab wakes pending video waits and rechecks the playback clock.

For a longer Firefox recovery test, use an idle, signed-in capture server through loopback or an SSH tunnel. Run `node test/stream-soak.mjs http://127.0.0.1:19879 360 VIDEO_ID "Video title"` with a real YouTube ID and a video longer than the test. This uses the server's shared Firefox and can add to its watch history. A disposable headless Chrome profile supplies one fixed library result, starts real capture, changes tabs, and returns for the last 40 seconds. Set `SOAK_LOCAL_BUILD=1` after building to test a new app shell against the server before deployment. The decoder chunk and CSS must already be available on the server.

Set `SOAK_REQUIRE_CAPTURE=1` to fail if capture ownership changes, any five-second sample lacks frame or audio progress, or an audio scheduling gap exceeds 10 ms. The test logs canvas draws and scheduled Web Audio buffers every five seconds. Inspect `gaps` and `maxGap` (seconds) for scheduling interruptions over 10 ms, including transitions between sources. Silence inside the encoded track requires a separate audio check. A passing run confirms background progress and foreground recovery, and can still include interruptions.


The controls show the current canvas resolution after the first frame appears. Open **Playback diagnostics** in the player to see first-frame time, canvas size, the requested decoder preference, drawn and late frames, and audio queued ahead. The longest draw gap and the count of gaps of at least 250 ms measure interruptions in canvas updates. The average canvas draw rate counts updates over measured foreground playback, including visible stalls. A steady 30 fps test clip should report close to 30 fps across its measured duration. Frame wait covers reads and decoding. OpenPlay requests hardware decoding and can retry once with the browser's default if the video decoder fails during startup or playback. A retry during playback resumes near the current position. The browser does not report which decoder it actually uses to OpenPlay. Measurements describe the current stream opening and reset after a seek or replay. The panel keeps its measurements in the browser until the page closes. Use **Copy playback report** to share the current measurements. The report omits media titles, URLs, and account details.

On a Linux Jellyfin host with Intel Quick Sync, run `python3 tools/benchmark_quicksync.py --compare-software` while playback is idle, as a user with access to the render device. It measures one transcode at a time at 480p and 720p and reports the verified output size, real-time factor, and FFmpeg CPU time. It uses a synthetic 1080p30 sample by default. Pass `--input` to measure a specific local codec and `--device` to select another render node. The software run is a two-thread reference. The benchmark covers server decode, scaling, and encode throughput. Use Playback diagnostics separately to measure browser playback and network behavior.

## Parked-vehicle playback check

1. While parked, open your deployment's authenticated HTTPS URL in the car browser. Verify the page reports a secure context and WebCodecs support. A Tailscale Serve address requires a route and identity that Tailscale can authorize for the device. [Tailscale Serve documentation](https://tailscale.com/docs/features/tailscale-serve)
2. With playback-check media installed, select **720p preferred** and run the full one-minute playback check. Confirm the controls show **1280 × 720**, listen for the test tones, and use **Copy playback report** after playback ends.
3. Repeat with **480p bandwidth saver** and confirm **854 × 480**. Record the firmware version, connection type, whether the tones stayed in sync with the flashes, and both playback reports.
4. While a YouTube video plays, tap the picture to show the controls and choose **Back to library**. Open a Jellyfin item and verify that it takes over from YouTube. Repeat from Jellyfin to YouTube. If you use Firefox capture, leave OpenPlay for another activity during a separate run and check that the capture adapter goes idle or reports the capture stopped. Use a game for that handoff if one is available.

### Paired HTTPS on home Wi-Fi

Run the optional gateway on the same machine as the loopback OpenPlay app. Use a DNS name covered by a certificate the vehicle browser trusts, and configure your home DNS so that name resolves to the server's private LAN IPv4 address. The gateway accepts private IPv4 connections, uses a one-time PIN to pair the browser, and sends authorized requests to the loopback app. Keep the listener on your LAN and keep the app's own listener on loopback.

```bash
pairing="$HOME/.local/state/openplay-lan-pairing"
node tools/issue_pairing_pin.mjs "$pairing"
OPENPLAY_LAN_HOST=openplay.example.com:8444 \
OPENPLAY_LAN_BIND=192.168.1.10 \
OPENPLAY_LAN_TLS_CERT=/path/to/fullchain.pem \
OPENPLAY_LAN_TLS_KEY=/path/to/privkey.pem \
OPENPLAY_PAIRING_DIRECTORY="$pairing" \
OPENPLAY_APP_PORT=8787 \
node tools/public_gateway.mjs
```

Open the matching HTTPS URL on the car's Wi-Fi and enter the displayed PIN. It expires after ten minutes or five incorrect attempts. Keep the TLS key and pairing directory private, and start the app with `COOKIE_SECURE=true`. Use a separate pairing directory if you also operate a public proxy. Prefer a dedicated hostname so the LAN DNS record applies only to OpenPlay. A Tailscale HTTPS certificate for a dedicated machine name also works with a local DNS record for that name. [Tailscale certificate documentation](https://tailscale.com/docs/how-to/set-up-https-certificates)

On Unix, send `SIGHUP` to the LAN gateway process after replacing both TLS files. New connections use the renewed certificate and existing connections stay open. A failed reload leaves the previous certificate active and logs a warning. On Windows, restart the LAN gateway after renewal.

To remove every paired browser from this gateway, run `node tools/issue_pairing_pin.mjs "$pairing" --revoke-all`, then send `SIGHUP` to the Unix LAN gateway or restart the gateway. This also invalidates any unused PIN. Issue a fresh PIN when you are ready to pair again. Creating a PIN on its own keeps existing browser pairings.

If an eligible YouTube or Jellyfin stream stops delivering media or repeatedly misses frame deadlines after playback begins, OpenPlay can try 480p bandwidth saver once from the current position. Your saved preference still applies to the next video you choose.

Jellyfin **Auto** also checks how long Jellyfin takes to prepare each HLS segment. When two consecutive preparations take longer than the media they contain and the audio reserve runs low, Auto can switch once to a less demanding version with compatible audio and a similar duration. This works even at 480p. A slow network transfer alone does not trigger a file change. Hidden tabs skip these timing decisions. Without the gateway timing header, ordinary quality fallback still works.

During eligible Jellyfin or direct YouTube playback above 480p, use **Switch to 480p** in the player controls to reopen the current video near the same position. This leaves your saved quality preference in place for the next video.

### Media development and VM releases

Use the primary checkout for media development. Keep the local Windows game preview in its own worktree on `codex/game-preview`. Check `git worktree list` and `git status -sb` before switching. Preserve local profiles, playback evidence and untracked build products. The Git revision in the running service is available at `/api/health` for managed releases.

Firefox can reuse up to eight successful stream selections for five minutes. Each reuse checks the media tracks and issues new handles. A stale track triggers fresh extraction. After two consecutive lookups where every probe returned HTTP 403, Firefox goes straight to the signed-in page for that title and quality for 45 seconds. Direct client refreshes bypass both reuse and cooldown. The app logs aggregate lookup time, extraction time, probe count and HTTP 403 count. The capture service logs attempts, height and fallback decisions. A retry can mean a usable lower-resolution result or an upstream failure.

The public and tailnet gateways are managed separately from the media archive. Both need the same-origin JSON POST routes for Jellyfin progress and subtitles and forward only the numeric Jellyfin preparation timing on media responses. Update the web app and capture service together. Firefox controls now require a selection lease from the opening request through cleanup. Reload older browser tabs before starting another Firefox video after an upgrade.

The release helper targets an existing Linux OpenPlay installation with the user services, loopback app on port 18787 and a working Node runtime. It packages committed media code and a fresh Vite build. It excludes local profiles, game sources, environment files and the checkout's existing dist and public directories.

1. From a clean checkout run `npm ci`, the relevant tests and `python tools/media_release.py build output/media.zip --companions output/companions` with unused paths in an existing directory. Record the printed Git revision and SHA-256. The archive manifest also records the revision and digest of each separately managed gateway, pairing and catalogue script. The optional export writes only those source files.
2. Transfer the archive and matching helper over authenticated SSH. On the VM run `python3 media_release.py stage media.zip --sha256 HASH` with the original digest. Staging verifies the package without switching services. Existing playback check clips and older static bundles stay available for open tabs.
3. Check the installed companion files with `python3 media_release.py verify-companions media.zip --gateway-dir GATEWAY_FOLDER --catalogue-dir CATALOGUE_FOLDER`. Back up each changed component before updating it separately and repeat the check. When idle, run `python3 media_release.py activate media.zip --sha256 HASH`. The helper checks for active capture, buffered playback and open connections, records the previous release, switches the app and capture service together, and restores the previous overrides on startup or verification failure. Keep the previous directory and companion backups for rollback.
4. Run `python3 media_release.py status` and check the actual client route. If needed use `python3 media_release.py rollback PREVIOUS_DIRECTORY_NAME` while idle. Use trusted archives only. A checksum checks integrity and does not establish origin.

Run `python3 media_release.py report` on the VM for a read-only summary of the last 24 hours (up to 5,000 app and capture log lines across releases). Counts describe lookup attempts and service events. A single selection can cause multiple attempts. The report also shows free disk space and the number of release directories. It does not start streams or remove releases.

In **Playback diagnostics**, compare the selection-to-frame time with source lookup, Firefox playback confirmation, fullscreen and playlist preparation, and the initial capture reserve. The still preview does not count as the first timed frame. Audio-only playback has no timed video frame. The server revision identifies the backend handling the capabilities request.

Firefox source time, estimated Web Audio signal activity, and scheduling gaps are separate measurements. The activity counter samples decoded audio without retaining it. Quiet passages can be intentional. Silence alone never triggers a retry.

### Optional playback check

To include the check in a Docker image, build and run the `playback-check` target.

```sh
docker build --pull --target playback-check --tag tesla-open-play:playback-check .
docker run --rm --init --read-only --tmpfs /tmp -p 127.0.0.1:8787:8787 tesla-open-play:playback-check
```

This target adds two synthetic one-minute clips and uses FFmpeg during the build. The default image stays smaller and omits the clips. Both images run without FFmpeg.

For a source installation, run `python tools/build_playback_check.py` after `npm run build` with FFmpeg and the `libx264` encoder available. This adds the clips to `dist/assets`. The next frontend build clears them.

When both clips are installed, **Run playback check** appears under **Settings**. The check uses the same player and HTTP path as regular playback and needs no media account.

While parked, select **720p preferred** and run the check. Look for a white flash and a short tone together every five seconds, and try Pause, seek, and Replay. Playback diagnostics show first-frame time, canvas size, and late frames. Repeat with **480p bandwidth saver** to compare. The clip checks the browser and network path. Provider negotiation and automatic recovery can be checked separately with a YouTube or Jellyfin stream.

Project code is available under the [MIT License](LICENSE). Third-party packages retain their own licenses. TeslaOpenPlay is an independent project.
