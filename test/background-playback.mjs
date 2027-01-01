import { installYouTubeFixture, splitAudioFixture } from './background-youtube.mjs';
import { publicReserveFixture } from './public-reserve.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';

// Playwright forces focus emulation. Use a temporary Chrome profile so
// document.hidden and background throttling reflect a real tab switch.
const fixture = process.argv.includes('--jellyfin-fixture');
const handoff = process.argv.includes('--handoff-fixture');
const capture = handoff || process.argv.includes('--capture-fixture');
const split = process.argv.includes('--split-fixture');
const youtube = capture || split || process.argv.includes('--youtube-fixture');
function installJellyfinFixture(seek) {
  const nativeFetch = window.fetch;
  window.reports = [];
  window.stops = [];
  window.openings = 0;
  window.fetch = async (input, options) => {
    const path = new URL(input.url ?? input, location.href).pathname;
    if (!path.startsWith('/api/jellyfin/')) return nativeFetch(input, options);
    if (path.endsWith('/me')) return Response.json({ user: { id: 'fixture' } });
    if (path.endsWith('/catalogue')) return Response.json({
      libraries: [], items: [{ id: 'c'.repeat(32), type: 'Movie', name: 'Hidden tab', duration: 60, resumeAt: seek ? 6 : 0 }],
    });
    if (path.includes('/playback/')) return Response.json({
      streamUrl: '/assets/openplay-check-720.m3u8', duration: 60, sourceIndex: 0,
      sourceHeight: 720, serverTranscoding: true, grant: String(++window.openings).padStart(32, '0'),
      subtitleTracks: [{ index: 3, language: 'eng' }],
    });
    if (path.endsWith('/subtitles')) return Response.json({
      vtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nBefore\n\n00:00:10.000 --> 00:00:55.000\nAfter',
    });
    if (path.endsWith('/progress')) window.reports.push(JSON.parse(options.body).position);
    if (path.endsWith('/release')) window.stops.push(JSON.parse(options.body).position);
    return Response.json({ ok: true, synced: true });
  };
  localStorage.setItem('openplay-jf-progress-fixture', 'on');
  localStorage.setItem('openplay-jf-quality', 'auto');
  localStorage.setItem('openplay-jf-sub-language', 'eng');
}
const delayTimers = process.argv.includes('--delay-timers');
const headless = process.argv.includes('--headless');
const url = process.argv.slice(2).find(arg => !arg.startsWith('--')) || 'http://127.0.0.1:8787';
const publicTest = process.argv.includes('--public-reserve');
if (publicTest && !fixture) throw new Error('Use --public-reserve with --jellyfin-fixture');
const dir = await mkdtemp(join(tmpdir(), 'openplay-background-'));
const gateway = publicTest ? await publicReserveFixture(url, dir) : null;
const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  [...(gateway?.args ?? []), ...(headless ? ['--headless=new'] : []), '--user-data-dir=' + dir, '--remote-debugging-port=0', '--mute-audio', '--no-first-run', '--no-default-browser-check', 'about:blank'],
  { stdio: 'ignore' });
const exited = once(chrome, 'exit');
async function until(check, attempts = 100) {
  for (let i = 0; i < attempts; ++i) {
    const result = await check();
    if (result) return result;
    await wait(100);
  }
  throw new Error('Timeout waiting for ' + check);
}
try {
  const port = await until(() => readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => ''));
  const base = 'http://127.0.0.1:' + Number(port.split('\n')[0]);
  const tab = await (await fetch(base + '/json/new?about:blank', { method: 'PUT' })).json();
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await once(socket, 'open');
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    socket.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id !== key) return;
      if (msg.error || msg.result.exceptionDetails) reject(new Error(JSON.stringify(msg)));
      else resolve(msg.result);
    };
    socket.send(JSON.stringify({ id: key, method, params }));
  });
  const js = async expression => (await send('Runtime.evaluate', { expression, userGesture: true, returnByValue: true })).result.value;
  const click = selector => js('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const state = name => until(async () => await js("document.querySelector('.player-panel')?.dataset.state") === name);
  await send('Page.enable');
  if (split) {
    const audio = splitAudioFixture();
    await send('Fetch.enable', { patterns: [{ urlPattern: '*/assets/openplay-split-test.wav' }] });
    socket.addEventListener('message', ({ data }) => {
      const event = JSON.parse(data);
      if (event.method !== 'Fetch.requestPaused') return;
      const range = event.params.request.headers.Range ?? event.params.request.headers.range;
      const offset = Number(/^bytes=(\d+)-/.exec(range)?.[1] || 0);
      socket.send(JSON.stringify({ id: ++id, method: 'Fetch.fulfillRequest', params: {
        requestId: event.params.requestId, responseCode: 206, body: audio.subarray(offset).toString('base64'),
        responseHeaders: [{ name: 'Content-Type', value: 'audio/wav' }, { name: 'Accept-Ranges', value: 'bytes' },
          { name: 'Content-Length', value: String(audio.length - offset) },
          { name: 'Content-Range', value: `bytes ${offset}-${audio.length - 1}/${audio.length}` }],
      } }));
    });
  }
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `const orig = AudioBufferSourceNode.prototype.start;
    window.copies = 0;
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(...args) {
      if (this.canvas.isConnected) {
        window.copies++;
        const left = window.delayedUntil - performance.now();
        // Exclude the edges of the delay, when normal timers may still fire.
        if (document.hidden && left > 250 && left < 3000) {
          window.framesWhileDelayed = (window.framesWhileDelayed || 0) + 1;
        }
      }
      return draw.apply(this, args);
    };
    window.maxAudioGap = 0;
    window.scheduled = 0;
    AudioBufferSourceNode.prototype.start = function(...args) {
      // A failed source can continue to schedule quiet buffers. The fixture
      // contains a tone, so also require decoded signal to keep arriving.
      const channel = this.buffer.getChannelData(0);
      for (let i = 0; i < channel.length; i += 16) {
        if (Math.abs(channel[i]) > 0.002) { window.withSound = (window.withSound || 0) + 1; break; }
      }
      window.output = this.context;
      if (window.scheduled && args[0] - window.scheduled > window.maxAudioGap) {
        window.maxAudioGap = args[0] - window.scheduled;
        if (window.maxAudioGap > 0.01) window.gapStart = window.scheduled;
      }
      window.scheduled = args[0] + this.buffer.duration - (args[1] || 0);
      return orig.apply(this, args);
    };` });
  if (delayTimers || split) {
    // Delay timer wake-ups for four seconds while the audio clock continues.
    // Do not busy-loop or freeze the browser's audio process.
    function throttle(split) {
      const native = window.setTimeout;
      let hiddenAt;
      document.addEventListener('visibilitychange', () => {
        hiddenAt = document.hidden ? performance.now() : undefined;
        window.holdVideo = false;
      });
      window.setTimeout = (callback, delay, ...args) => {
        const elapsed = performance.now() - hiddenAt;
        if (split && elapsed > 13000 && delay <= 250) {
          // Simulate a suspended page after the normal timer-throttling test.
          // Audio keeps playing while no frame clock notifications arrive.
          window.holdVideo = true;
          delay = 30000;
        }
        if (elapsed >= 7000 && elapsed < 11000) {
          window.timerDelayed = true;
          window.delayedUntil = performance.now() + 11000 - elapsed;
          delay = Math.max(delay || 0, 11000 - elapsed);
        }
        return native(callback, delay, ...args);
      };
    }
    await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + throttle + ')(' + split + ')' });
  }
  if (handoff) await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    // A replacement can fail its first hardware decode on Linux even
    // though the original capture is already using a working decoder.
    const NativeDecoder = window.VideoDecoder;
    window.directDecoders = [];
    window.VideoDecoder = class extends NativeDecoder {
      configure(config) {
        if (window.tailEnd) {
          window.directDecoders.push(config.hardwareAcceleration);
          if (config.hardwareAcceleration === 'prefer-hardware') {
            throw new DOMException('Hardware unavailable during recovery', 'NotSupportedError');
          }
        }
        super.configure(config);
      }
    };
    document.addEventListener('DOMContentLoaded', () => {
      const panel = document.querySelector('.player-panel');
      new MutationObserver(() => {
        if (window.tailEnd > window.output?.currentTime &&
            (panel.dataset.state !== 'playing' || document.querySelector('#toggle').getAttribute('aria-label') !== 'Pause')) {
          window.lostPause = true;
        }
      }).observe(panel, { attributes: true, attributeFilter: ['data-state'] });
    });
    const stop = AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.stop = function(when) {
      if (when > this.context.currentTime && this.context === window.output) {
        window.tailLength ??= when - this.context.currentTime;
        window.tailEnd = when;
        window.scheduled = Math.min(window.scheduled, when);
        window.originalContext = this.context;
      }
      return stop.apply(this, arguments);
    };
    const schedule = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function(when) {
      if (window.tailEnd && this.context === window.originalContext && Number.isFinite(when)) {
        window.junction ??= when - window.tailEnd;
      }
      return schedule.apply(this, arguments);
    };` });
  if (youtube) await send('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + installYouTubeFixture + ')(' + [capture, split, handoff].join(',') + ')',
  });
  if (fixture) await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installJellyfinFixture + ')(' + publicTest + ')' });
  await send('Page.navigate', { url: gateway?.url ?? url });
  const ready = () => until(() => js("document.querySelector('#playback-check')?.hidden === false"));
  await ready();
  const option = "document.querySelector('#background-playback').checked";
  assert.equal(await js(option), true);
  const sample = () => js(`({ time: (window.nativeAudio ?? window.output).currentTime,
    audio: window.nativeAudio ? (nativeAudio.paused ? 'paused' : 'running') : output.state, hidden: document.hidden,
    decoded: window.nativeAudio?.webkitAudioDecodedByteCount, decoders: window.decoders,
    progress: +document.querySelector('#seek').value, state: document.querySelector('.player-panel').dataset.state,
    frames: window.copies, withSound: window.withSound || 0,
    scheduled: window.scheduled, maxAudioGap: window.maxAudioGap, gapStart: window.gapStart })`);
  const play = async () => {
    if (fixture) {
      await click('[data-tab=jellyfin]');
      await until(() => js("!!document.querySelector('.jf-card')"));
      await click('.jf-card');
    } else if (youtube) {
      await until(() => js("!!document.querySelector('.yt-card')"));
      if (capture) {
        await click('#settings-open');
        await click('#yt-account-playback');
        await click('#settings [data-close]');
      }
      await click('.yt-card');
    } else {
      await click('#settings-open');
      await click('#playback-check');
    }
  };
  await play();
  await state('playing');
  await wait(capture ? 7300 : 2000);
  const before = await sample();
  if (publicTest) {
    assert.ok(before.progress >= 100, 'playback did not resume at the six-second mark');
    assert.ok(before.scheduled - before.time >= 9.5, 'public seek must have ten seconds of scheduled audio');
  }
  if (fixture) assert.equal(await js("document.querySelector('#caption-layer').textContent"), 'Before');
  const { windowId } = await send('Browser.getWindowForTarget');
  const setHidden = async hidden => {
    if (headless && hidden) await fetch(base + '/json/new?about:blank', { method: 'PUT' });
    if (!headless) await send('Browser.setWindowBounds', { windowId, bounds: { windowState: hidden ? 'minimized' : 'normal' } });
    if (!hidden) await send('Page.bringToFront');
    await until(async () => await js('document.hidden') === hidden);
  };
  await setHidden(true);
  if (split) {
    await js('window.initialAudio = window.nativeAudio');
    await wait(17000);
    assert.equal(await js('window.holdVideo'), true);
    await js('window.heldFrames = window.copies');
    await wait(8000);
    assert.equal(await js('window.copies === window.heldFrames'), true, 'the picture must be stale before restore');
  } else await wait(25000);
  let hidden = await sample();
  if (capture && !handoff && hidden.scheduled <= before.scheduled + 22) {
    // Live audio arrives in two-second segments. At the sampling boundary
    // Chrome can still have the next segment in flight. Require a healthy
    // reserve here and check progress again after one playlist refresh.
    assert.ok(hidden.hidden && hidden.state === 'playing' && hidden.audio === 'running');
    assert.ok(hidden.scheduled > hidden.time + 3 && hidden.maxAudioGap < 0.01);
    await wait(2200);
    hidden = await sample();
  }
  assert.ok(hidden.hidden);
  console.log({ before, hidden });
  if (delayTimers || split) {
    assert.ok(await js('window.timerDelayed'), 'The timer delay must actually be exercised');
    const draws = await js('window.framesWhileDelayed || 0');
    console.log('Canvas frames during timer delay', draws);
    assert.ok(draws >= 3, 'video must follow the audio clock during the timer delay');
  }
  assert.ok(hidden.frames > before.frames + 30, 'canvas must advance in the background');
  assert.equal(hidden.state, 'playing');
  assert.equal(hidden.audio, 'running');
  if (split) {
    assert.ok(hidden.decoded > before.decoded, 'native audio must continue decoding');
  } else {
    assert.ok(hidden.scheduled > hidden.time, 'audio must still be queued when sampled');
    assert.ok(hidden.scheduled > before.scheduled + 22, 'scheduled audio must advance with the clock');
    assert.ok(hidden.withSound > before.withSound + 30, 'decoded sound must continue while hidden');
    assert.ok(hidden.maxAudioGap < 0.01, 'audio scheduling gap exceeded 10 ms');
  }
  assert.ok(hidden.time > before.time + 23);
  if (!capture) assert.ok(hidden.progress > before.progress + 330);
  if (youtube) {
    assert.equal(await js('window.openings'), handoff ? 2 : 1);
    assert.equal(await js('window.stops.length'), handoff ? 1 : 0);
    if (handoff) {
      const timing = await js('({ tail: window.tailLength, junction: window.junction, decoders: window.directDecoders })');
      console.log('Firefox to direct audio timing in seconds', timing);
      assert.equal(await js('window.playedDuringOpen'), true, 'keep capture running during the cold media read');
      assert.equal(await js('window.originalContext === window.output'), true);
      assert.deepEqual(timing.decoders.slice(0, 2), ['prefer-hardware', 'no-preference']);
      assert.equal(await js('Boolean(window.lostPause)'), false, 'Pause must remain available while captured sound plays');
      assert.ok(timing.tail > 2 && timing.tail <= 2.500001, 'fixture must exercise the full capture tail');
      assert.ok(Math.abs(timing.junction) < 0.01, 'a gap or overlap at the recovery boundary');
    }
  }
  await setHidden(false);
  await until(async () => (await sample()).frames > hidden.frames + 10, split ? 30 : 100);
  assert.ok((await sample()).progress >= hidden.progress);
  // The scheduler can go from 12 s queued to a 2 s horizon on return.
  // Allow that audio to drain and the next five-second test tone to arrive.
  if (split) {
    const restored = await sample();
    console.log({ restored });
    assert.equal(restored.decoders, hidden.decoders + 1, 'replace the stale decoder exactly once');
    assert.ok(restored.time > hidden.time && restored.decoded > hidden.decoded);
    assert.equal(await js('window.nativeAudio === window.initialAudio && window.openings === 1'), true);
    assert.ok(Math.abs(restored.progress * 0.06 - restored.time) < 0.6);
  } else await until(async () => (await sample()).withSound > hidden.withSound, 200);
  assert.ok((await sample()).maxAudioGap < 0.01, 'audio gap on return exceeded 10 ms');
  if (fixture) {
    assert.equal(await js('window.openings'), 1);
    assert.equal(await js('window.stops.length'), 0);
    assert.ok(await js('window.reports.at(-1)') > 12);
    assert.equal(await js("document.querySelector('#caption-layer').textContent"), 'After');
    console.log('Progress reports while hidden', await js('window.reports'));
  }
  await click('#toggle');
  await state('paused');
  await setHidden(true);
  await wait(500);
  await setHidden(false);
  await state('paused');
  if (fixture) assert.ok(await js('window.stops[0]') > 20);
  if (capture) assert.deepEqual(await js('window.stops'), ['local-test']);
  await click('#theater');
  await click('#settings-open');
  await click('#background-playback');
  await send('Page.reload');
  await wait(500);
  await ready();
  assert.equal(await js(option), false);
  await play();
  await state('playing');
  if (fixture) await until(() => js('window.reports.length > 0'));
  if (split) {
    await wait(1000);
    console.log('Resumed native audio after reload', await sample());
  }
  if (youtube && !capture) await until(() => js('window.copies > 0'));
  await setHidden(true);
  // A shared capture must relinquish its lease on opt-out. Direct and
  // Jellyfin players keep their paused position without opening a source.
  const expectedState = capture ? 'stopped' : 'paused';
  await state(expectedState);
  await setHidden(false);
  await state(expectedState);
  if (fixture) assert.equal(await js('window.stops.length'), 1);
  if (capture) await until(() => js("window.stops[0] === 'local-test'"));
  console.log('Background audio, video return, manual pause and saved opt-out passed.');
  await send('Browser.close');
} finally {
  gateway?.close();
  if (chrome.exitCode === null) chrome.kill();
  await exited;
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
