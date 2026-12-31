import assert from 'node:assert/strict';

export async function checkIndependentShelves(page, app) {
  const allowCollections = Promise.withResolvers();
  const id = 'a'.repeat(32), version = 'r'.repeat(24);
  const opens = [];
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => localStorage.setItem('openplay-jf-audio-language', 'rus'));
  await page.route('**/api/jellyfin/me', r => r.fulfill({ json: { user: { id: 'fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?*', async r => {
    const query = new URL(r.request().url()).searchParams;
    if (query.has('parent')) {
      await allowCollections.promise;
      return r.fulfill({ json: { items: [{ id, folder: true, name: 'Late collection' }] } });
    }
    if (query.get('shelf') === 'resume') return r.fulfill({ json: {
      continuing: [{ id, name: 'Ready film', type: 'Movie', duration: 60, resumeAt: 10 }],
    } });
    if (query.get('shelf') === 'latest') return r.fulfill({ status: 502, json: { error: 'Delayed feed' } });
    return r.fulfill({ json: { shelf: 'libraries', items: [],
      libraries: [{ id, name: 'Collections', collections: true, folder: true }] } });
  });
  await page.route('**/api/jellyfin/playback/*', r => {
    const query = Object.fromEntries(new URL(r.request().url()).searchParams);
    opens.push(query);
    const reordered = opens.length > 1;
    const correct = !reordered || (query.version === version && query.language === 'rus');
    const index = reordered ? 5 : 1;
    return r.fulfill({ json: {
      version, sourceIndex: reordered ? 1 : 0, duration: 60, audioIndex: index,
      audioTracks: [{ index, language: correct ? 'rus' : 'eng' }], grant: 'b'.repeat(32),
      streamUrl: '/assets/openplay-check-480.m3u8',
    } });
  });
  await page.route('**/api/jellyfin/release', r => r.fulfill({ json: { ok: true } }));
  try {
    await page.goto(app.href);
    await page.click('[data-tab=jellyfin]');
    const film = page.getByText('Ready film', { exact: true });
    await film.waitFor({ timeout: 3000 });
    const before = await film.boundingBox();
    allowCollections.resolve();
    await page.getByText('Late collection', { exact: true }).waitFor();
    assert.deepEqual(await film.boundingBox(), before);
    await film.click();
    await page.waitForSelector('#playback-resolution');
    await page.click('#toggle');
    await page.waitForSelector('.player-panel[data-state=paused]');
    await page.click('#toggle');
    await page.waitForSelector('.player-panel[data-state=playing]');
    assert.equal(opens.length, 2);
    assert.equal(opens[1].version, version);
    assert.equal(opens[1].language, 'rus');
    assert.match(await page.textContent('#audio-track option:checked'), /Russian.*#5/);
    await page.click('#stop');
    console.log('Independent shelves stayed fixed and resumed Russian audio after a version reorder.');
  } finally {
    allowCollections.resolve();
    await page.close();
  }
}

export async function checkSlowSource(page, app) {
  // Real HLS playback with synthetic upstream timings. Hold the next
  // segment so the audio reserve actually falls below the Auto threshold.
  const gate = Promise.withResolvers();
  const opens = [], releases = [];
  let previousPosition;
  const key = 'a'.repeat(24);
  await page.addInitScript(() => {
    localStorage.setItem('openplay-jf-quality', 'auto');
    localStorage.setItem('openplay-jf-audio-language', 'rus');
    Object.defineProperty(navigator, 'connection', { value: { saveData: true } });
    const Observer = window.PerformanceObserver;
    window.PerformanceObserver = class extends Observer {
      constructor(callback) {
        super(list => callback({ getEntries: () => list.getEntries().map(e =>
          e.name.includes('openplay-check-480-') ? { name: e.name, transferSize: 1024, duration: 2600,
            responseStatus: 200, serverTiming: [{ name: 'jellyfin', duration: 2490 }] } : e) }));
      }
    };
  });
  await page.route('**/api/jellyfin/me', r => r.fulfill({ json: { user: { id: 'fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?*', r => r.fulfill({ json: {
    libraries: [], items: [{ id: 'c'.repeat(32), name: 'Slow file', type: 'Movie' }],
  } }));
  await page.route('**/api/jellyfin/release', r => {
    releases.push(r.request().postDataJSON().grant);
    return r.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/jellyfin/playback/*', async r => {
    const query = Object.fromEntries(new URL(r.request().url()).searchParams);
    opens.push(query);
    const alternate = query.lighter === '1';
    if (alternate) {
      previousPosition = Number(await page.inputValue('#seek'));
      gate.resolve();
    }
    return r.fulfill({ json: {
      sourceIndex: alternate ? 0 : 1, version: alternate ? 'b'.repeat(24) : key,
      audioTracks: [{ index: 5, language: 'rus' }], audioIndex: 5, duration: 60,
      sourceHeight: alternate ? 720 : 2160, serverTranscoding: true, hasLighter: true,
      grant: String(opens.length).padStart(32, '0'), streamUrl: '/assets/openplay-check-480.m3u8',
    } });
  });
  await page.route('**/assets/openplay-check-480-002.m4s', async r => {
    await gate.promise;
    await r.continue();
  });
  try {
    await page.goto(app.href);
    await page.click('[data-tab=jellyfin]');
    await page.click('.jf-card');
    await page.waitForFunction(() => document.querySelector('#message').textContent.includes('lighter version') &&
      document.querySelector('.player-panel').dataset.state === 'playing', null, { timeout: 14000 });
    assert.ok(previousPosition > 25, 'expected a mid-stream transition');
    assert.ok(Number(await page.inputValue('#seek')) >= previousPosition - 2, 'the replacement lost the current position');
    await page.waitForFunction(() => Number(document.querySelector('#seek').value) > 72, null, { timeout: 5000 });
    assert.equal(opens.length, 2);
    assert.deepEqual(releases, ['1'.padStart(32, '0')]);
    assert.equal(opens[1].version, key);
    assert.equal(opens[1].lighter, '1');
    assert.equal(opens[1].language, 'rus');
    assert.equal(opens[1].quality, '480');
    assert.equal(opens[1].audio, undefined);
    await page.click('#stop');
    console.log('Jellyfin Auto switched input once during slow preparation at 480p and retained Russian audio.');
  } finally {
    gate.resolve();
    await page.close();
  }
}

// Exercise the real decoder with local HLS, and optionally a synthetic MP4
// carrying a 330 Hz first track and an 880 Hz second track.
export async function checkJellyfinOptions(page, app, dualAudio) {
  page.setDefaultTimeout(10_000);
  const errors = [], reports = [], releases = [], opens = [], requests = [];
  const duration = dualAudio ? 30 : 60;
  const item = { id: 'c'.repeat(32), name: 'Test film', type: 'Movie', resumeAt: 7, duration };
  const state = name => page.waitForSelector('.player-panel[data-state=' + name + ']');
  const waitFrame = () => page.waitForSelector('#playback-resolution');
  const close = selector => page.click(selector + ' [data-close]');
  const seek = seconds => page.locator('#seek').evaluate((control, pct) => {
    control.value = pct;
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.dispatchEvent(new Event('change', { bubbles: true }));
  }, Math.round(seconds / duration * 1000));
  let userId = 'viewer';
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/jellyfin/me', r => r.fulfill({ json: { user: { id: userId } } }));
  await page.route('**/api/jellyfin/catalogue?*', r => r.fulfill({ json: { libraries: [], continuing: [item], items: [] } }));
  await page.route('**/api/jellyfin/playback/*', r => {
    const query = new URL(r.request().url()).searchParams;
    opens.push(Object.fromEntries(query));
    const audioIndex = Number(query.get('audio') ?? (query.get('language') === 'ukr' ? 4 : 1));
    return r.fulfill({ json: {
      streamUrl: dualAudio ? '/dual.mp4' : '/assets/openplay-check-480.m3u8',
      duration, sourceIndex: 0, sourceHeight: 480, grant: String(opens.length).padStart(32, '0'),
      audioIndex, audioOrdinal: dualAudio ? (audioIndex === 4 ? 1 : 0) : undefined,
      audioTracks: [{ index: 1, language: 'eng' }, { index: 4, language: 'ukr' }],
      subtitleTracks: [{ index: 5, language: 'ukr' }, { index: 6, language: 'eng' }],
      bitmapCount: 1,
    } });
  });
  if (dualAudio) {
    await page.route('**/dual.mp4', r => r.fulfill({ path: dualAudio, contentType: 'video/mp4' }));
    await page.addInitScript(() => {
      window.tones = [];
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function(...args) {
        const data = this.buffer.getChannelData(0);
        let crossings = 0;
        for (let i = 1; i < data.length; i++) if (data[i - 1] <= 0 && data[i] > 0) crossings++;
        window.tones.push(crossings / this.buffer.duration);
        return start.apply(this, args);
      };
    });
  }
  const verifyTone = async frequency => {
    if (!dualAudio) return;
    await page.waitForFunction(() => window.tones.length > 10);
    const median = await page.evaluate(() => {
      const data = window.tones.splice(0).sort((a, b) => a - b);
      return data[Math.floor(data.length / 2)];
    });
    assert.ok(Math.abs(frequency - median) < 65, 'Decoded tone was ' + median + ' Hz instead of ' + frequency);
  };
  await page.route('**/api/jellyfin/subtitles', r => {
    const body = r.request().postDataJSON();
    requests.push(body);
    const first = body.index === 5 ? 'Вітаю &amp; світ' : 'Hello';
    return r.fulfill({ json: { vtt: 'WEBVTT\n\n00:00:00.000 --> 00:00:10.000\n<i>' + first +
      '</i>\n\n00:00:10.000 --> 00:00:25.000\nNext line' } });
  });
  for (const [path, out] of [['release', releases], ['progress', reports]]) {
    await page.route('**/api/jellyfin/' + path, r => {
      out.push(r.request().postDataJSON());
      return r.fulfill({ json: { ok: true, synced: true } });
    });
  }
  try {
    await page.goto(app.href);
    await page.click('[data-tab=jellyfin]');
    await page.click('.jf-card');
    await waitFrame();
    await verifyTone(330);
    const stopped = page.waitForResponse('**/api/jellyfin/release');
    await page.click('#stop');
    await stopped;
    assert.equal(reports.length, 0);
    assert.equal(requests.length, 0);
    assert.deepEqual(Object.keys(releases[0]), ['grant']);
    await page.click('#settings-open');
    await page.check('#jf-sync');
    await page.selectOption('#jf-audio-language', 'ukr');
    await page.selectOption('#jf-sub-language', 'ukr');
    await page.selectOption('#jf-quality', '480p30');
    await close('#settings');
    const started = page.waitForResponse('**/api/jellyfin/progress');
    await page.click('.start-over');
    await started;
    await waitFrame();
    await page.waitForSelector('#caption-layer:not([hidden])');
    assert.equal(await page.textContent('#caption-layer'), 'Вітаю & світ');
    assert.equal(opens.at(-1).quality, '480');
    assert.equal(opens.at(-1).language, 'ukr');
    assert.equal(requests.at(-1).index, 5);
    assert.ok(reports[0].position < 1);
    assert.equal(reports[0].userId, userId);
    await verifyTone(880);
    await page.click('#toggle');
    await state('paused');
    await seek(15);
    assert.equal(await page.textContent('#caption-layer'), 'Next line');
    await page.click('#tracks');
    await page.selectOption('#caption-color', 'yellow');
    await page.selectOption('#caption-size', '1.3');
    await page.click('#later');
    assert.equal(await page.textContent('#caption-delay'), '0.1 s');
    await page.selectOption('#audio-track', '1');
    assert.equal(opens.length, 2, 'Changing audio while paused must not restart playback');
    const resumed = page.waitForResponse('**/api/jellyfin/progress');
    await page.click('#toggle');
    await resumed;
    await waitFrame();
    await verifyTone(330);
    assert.equal(opens.at(-1).audio, '1');
    assert.ok(reports.at(-1).position >= 14.9);
    assert.equal(await page.inputValue('#sub-track'), '5');
    assert.equal(await page.textContent('#caption-delay'), '0.1 s');
    await page.click('#tracks');
    await page.selectOption('#sub-track', '');
    assert.equal(await page.locator('#caption-layer').isVisible(), false);
    await page.selectOption('#audio-track', '4');
    await waitFrame();
    await verifyTone(880);
    assert.equal(opens.at(-1).audio, '4');
    assert.equal(await page.inputValue('#sub-track'), '');
    assert.equal(releases.at(-1).userId, userId);
    assert.ok(releases.at(-1).position >= 14.9);
    const ended = page.waitForResponse('**/api/jellyfin/release');
    await seek(duration - 1.5);
    await state('ended');
    await ended;
    assert.equal(releases.at(-1).position, duration);
    await page.click('#stop');
    await page.reload();
    await page.click('#settings-open');
    await page.waitForSelector('#jf-sync:enabled');
    assert.equal(await page.isChecked('#jf-sync'), true);
    assert.equal(await page.inputValue('#jf-sub-language'), 'ukr');
    userId = 'second';
    await page.reload();
    await page.click('#settings-open');
    await page.waitForSelector('#jf-sync:enabled');
    assert.equal(await page.isChecked('#jf-sync'), false);
    assert.deepEqual(errors, []);
    console.log('Jellyfin sync consent, end, resume, start over, timed text and audio switching passed' +
      (dualAudio ? ' with two decoded test tones.' : '.'));
  } finally {
    await page.close();
  }
}
