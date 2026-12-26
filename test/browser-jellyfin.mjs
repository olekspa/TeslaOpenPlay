import assert from 'node:assert/strict';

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
