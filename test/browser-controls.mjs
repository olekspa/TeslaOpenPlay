import assert from 'node:assert/strict';

export async function checkControls(page, app, service) {
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 1280, height: 640 });
  const later = Promise.withResolvers();
  const item = { id: 'b'.repeat(32), type: 'Movie', name: 'Fixture', duration: 60, resumeAt: 20 };
  let opens = 0;
  await page.route('**/api/jellyfin/me', r => r.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?*', async r => {
    const shelf = new URL(r.request().url()).searchParams.get('shelf');
    if (shelf === 'resume') await later.promise;
    const json = shelf === 'libraries' ? { shelf, libraries: [
      { id: 'a'.repeat(32), name: 'Collections', folder: true, collections: true },
    ], items: [] } : shelf === 'resume' ? { continuing: [item] } :
      { items: shelf ? [] : [{ id: 'c'.repeat(32), name: 'Still Running', folder: true }] };
    await r.fulfill({ json });
  });
  await page.route('**/api/youtube/search?*', r => r.fulfill({ json: {
    // The earlier jump test saves its resume point in this browser context.
    // Reusing its ID can turn the three jumps below into a seek to the end.
    items: [{ id: 'QueueSeek01', title: 'Fixture', duration: 60 }],
  } }));
  await page.route('https://i.ytimg.com/**', r => r.abort());
  const lookup = r => ++opens === 1 ? r.fulfill({ status: 503, json: { error: 'Fixture busy' } }) :
    r.fulfill({ json: { streamUrl: '/assets/openplay-check-480.m3u8', duration: 60,
      sourceIndex: 0, height: 480, sourceHeight: 480, grant: String(opens).padStart(32, '0') } });
  await page.route('**/api/jellyfin/playback/*', lookup);
  await page.route('**/api/youtube/streams/*', lookup);
  await page.route('**/api/jellyfin/release', r => r.fulfill({ json: { ok: true } }));
  try {
    await page.goto(app.href);
    if (service === 'jellyfin') {
      await page.locator('[data-tab=jellyfin]').click();
      const shortcut = page.getByText('Still Running', { exact: true });
      const before = await shortcut.boundingBox();
      later.resolve();
      await page.locator('.jf-continuing').waitFor();
      assert.deepEqual(await shortcut.boundingBox(), before, 'A late resume shelf moved a shortcut');
    } else {
      await page.fill('#yt-search input', 'test');
      await page.locator('#yt-search button').click();
    }
    const target = page.locator('.queue-actions button:visible').first();
    const pinned = await target.boundingBox();
    await target.click();
    assert.deepEqual(await target.boundingBox(), pinned, 'Queue feedback moved the button');
    await page.locator('#play-queue summary').click();
    await page.locator('#queue-play').click();
    await page.waitForFunction(() => document.querySelector('#message').textContent.includes('Fixture busy'));
    assert.equal(await page.textContent('#queue-count'), '1');
    await page.locator('#toggle').click();
    await page.waitForSelector('#playback-resolution');
    await page.waitForFunction(() => document.querySelector('#queue-count').textContent === '0', null, { timeout: 2000 });
    assert.equal(await page.textContent('#queue-count'), '0');
    assert.equal(await page.locator('#play-queue').evaluate(e => Boolean(e.closest('[inert]'))), true);
    await page.evaluate(() => {
      window.loads = 0;
      const panel = document.querySelector('.player-panel');
      new MutationObserver(() => {
        if (panel.dataset.state === 'loading') window.loads++;
      }).observe(panel, { attributes: true, attributeFilter: ['data-state'] });
    });
    const button = page.locator('#skip-forward');
    const box = await button.boundingBox();
    const start = Number(await page.inputValue('#seek'));
    if (service === 'youtube') assert.ok(start < 35, 'The queued video should start without a saved position');
    for (let i = 0; i < 3; i++) {
      await page.mouse.click(box.x + 24, box.y + 22);
      if (i < 2) await page.waitForTimeout(75);
    }
    await page.waitForFunction(() => window.loads && document.querySelector('.player-panel').dataset.state === 'playing');
    await page.waitForSelector('#playback-resolution');
    assert.equal(await page.evaluate(() => window.loads), 1);
    assert.ok(Math.abs(Number(await page.inputValue('#seek')) - start - 500) < 35);
    assert.equal((await button.boundingBox()).y, box.y);
    await page.locator('#toggle').click();
    const paused = Number(await page.inputValue('#seek'));
    await page.locator('.screen').dblclick({ position: { x: 120, y: 180 } });
    assert.ok(Math.abs(Number(await page.inputValue('#seek')) - paused + 167) <= 2);
    assert.equal(opens, 2);
    await page.locator('#stop').click();
    await page.waitForFunction(() => !document.body.classList.contains('theater-open'));
    assert.equal(await page.locator('#play-queue').evaluate(e => Boolean(e.closest('[inert]'))), false);
    console.log(service + ' queue retry, fixed-position jumps, double-tap and theater focus passed.');
  } finally {
    later.resolve();
    await page.close();
  }
}
