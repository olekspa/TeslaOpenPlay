import assert from 'node:assert/strict';

export async function checkInterface(page, app) {
  page.setDefaultTimeout(8000);
  const errors = [], queries = [];
  let polls = 0;
  page.on('pageerror', e => errors.push(e.message));
  await page.route('https://i.ytimg.com/**', r => r.abort());
  await page.route('**/api/capabilities', r => r.fulfill({ json: {
    signedInYoutube: true, localCapture: true, playbackCheck: true,
  } }));
  await page.route('**/api/youtube/library?*', r => {
    queries.push(new URL(r.request().url()).searchParams.get('view'));
    return r.fulfill({ json: { signedIn: true, items: [{
      id: 'abcdefghijk', title: 'The first title', uploader: 'Channel', duration: 90,
    }] } });
  });
  await page.route('**/api/jellyfin/me', r => r.fulfill({ status: 401, json: {} }));
  await page.route('**/api/jellyfin/quick-connect/start', r => r.fulfill({ json: {
    code: '123456', expiresIn: 60, handle: 'test',
  } }));
  await page.route('**/api/jellyfin/quick-connect/poll', r => {
    polls++;
    return r.fulfill({ json: {} });
  });
  try {
    await page.goto(app.href);
    await page.waitForSelector('.yt-card strong');
    for (const [width, height] of [[1280, 640], [1024, 540], [844, 390], [390, 620], [320, 640]]) {
      await page.setViewportSize({ width, height });
      const title = await page.locator('.yt-card strong').boundingBox();
      assert.ok(title.y + title.height <= height, 'Title must be visible at ' + width);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      for (const control of ['#settings-open', '#play-queue summary', '[data-tab=jellyfin]', '#yt-search button']) {
        const box = await page.locator(control).boundingBox();
        assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= width, control + ' at ' + width);
      }
    }
    assert.equal(await page.locator('.yt-thumbnail').getAttribute('data-initial'), 'T');
    await page.click('#more-feeds');
    await page.waitForFunction(() => document.querySelector('#yt-account').scrollLeft > 0);
    await page.click('[data-yt-view=liked]');
    await page.waitForSelector('[data-yt-view=liked][aria-pressed=true]');
    await page.click('#local-history summary');
    await page.waitForSelector('#remember-history');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#history-rows').isVisible(), false);
    await page.click('#settings-open');
    assert.equal(await page.isChecked('#background-playback'), true);
    await page.waitForSelector('#yt-account-playback');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-open');
    await page.click('[data-tab=jellyfin]');
    assert.ok((await page.locator('#quick-connect').boundingBox()).y < 500);
    assert.equal(await page.locator('#yt-search').isVisible(), false);
    await page.click('#quick-connect');
    await page.getByText(/Enter code 123456/).waitFor();
    await page.click('#quick-cancel');
    assert.equal(await page.locator('#quick-connect-status').isVisible(), false);
    await page.waitForTimeout(2600);
    assert.equal(polls, 0);
    assert.deepEqual(queries, ['home', 'liked']);
    assert.deepEqual(errors, []);
    console.log('Compact UI passed at five widths, including keyboard, feed scroll and Quick Connect cancellation.');
  } finally {
    await page.close();
  }
}

export async function checkAutoFallback(page, app) {
  const qualities = [];
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true } });
    localStorage.setItem('openplay-jf-quality', 'auto');
  });
  await page.route('**/api/jellyfin/me', r => r.fulfill({ json: { user: { id: 'fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?*', r => r.fulfill({ json: {
    libraries: [], items: [{ name: 'Preferred only', type: 'Movie', id: 'c'.repeat(32) }],
  } }));
  await page.route('**/api/jellyfin/playback/*', r => {
    const saver = new URL(r.request().url()).searchParams.get('quality') === '480';
    qualities.push(saver);
    return saver ? r.fulfill({ status: 415, json: { error: 'Unavailable' } }) : r.fulfill({ json: {
      streamUrl: '/assets/openplay-check-720.m3u8', duration: 60, sourceIndex: 0, sourceHeight: 720, grant: 'a'.repeat(32),
    } });
  });
  await page.route('**/api/jellyfin/release', r => r.fulfill({ json: { ok: true } }));
  try {
    await page.goto(app.href);
    await page.click('[data-tab=jellyfin]');
    await page.click('.jf-card');
    await page.waitForSelector('#playback-resolution', { timeout: 10_000 });
    assert.deepEqual(qualities, [true, false]);
    assert.equal(await page.inputValue('#jf-quality'), 'auto');
    assert.equal(await page.locator('.quality-action').isVisible(), false);
    await page.click('#stop');
    console.log('Jellyfin Auto recovered when the server could not provide 480p.');
  } finally {
    await page.close();
  }
}
