import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const app = new URL(process.argv[2] || 'http://127.0.0.1:8787');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  console.log(`Testing with Google Chrome ${browser.version()}.`);
  for (const sample of [
    { quality: '720p30', width: 1280, height: 720, viewport: { width: 1280, height: 720 } },
    { quality: '480p30', width: 854, height: 480, viewport: { width: 390, height: 620 } },
  ]) {
    const context = await browser.newContext({ viewport: sample.viewport });
    try {
      await context.route('**/*', route =>
        new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort());
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: () => Promise.reject(new Error('Clipboard unavailable in smoke test.')) },
        });
      });
      await checkPlayback(await context.newPage(), sample);
    } finally {
      await context.close();
    }
  }
  const context = await browser.newContext();
  try {
    await checkDecoderOverlap(await context.newPage());
  } finally {
    await context.close();
  }
} finally {
  await browser.close();
}

async function checkDecoderOverlap(page) {
  const scripts = new Set();
  page.on('request', request => {
    if (request.resourceType() === 'script') scripts.add(request.url());
  });
  await page.route('**/api/jellyfin/me', route => route.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue', route => route.fulfill({ json: {
    libraries: [], items: [{ id: 'a'.repeat(32), name: 'Cold-start fixture', type: 'Movie' }],
  } }));
  let releaseLookup;
  const heldLookup = new Promise(resolve => { releaseLookup = resolve; });
  await page.route('**/api/jellyfin/playback/*', async route => {
    await heldLookup;
    await route.fulfill({ json: {
      streamUrl: '/assets/openplay-check-720.m3u8', duration: 60, sourceIndex: 0, sourceHeight: 720,
    } }).catch(() => {});
  });
  try {
    await page.goto(app.href);
    await page.locator('nav [data-tab=jellyfin]').click();
    const card = page.getByRole('button', { name: 'Cold-start fixture' });
    await card.waitFor();
    const browsingScripts = new Set(scripts);
    const lookup = page.waitForRequest(request => request.url().includes('/api/jellyfin/playback/'), { timeout: 8000 });
    const decoder = page.waitForRequest(request => request.resourceType() === 'script' &&
      request.url().startsWith(app.origin + '/assets/') && !browsingScripts.has(request.url()), { timeout: 8000 });
    await Promise.all([card.click(), lookup, decoder]);
    releaseLookup();
    await page.waitForFunction(() => document.querySelector('#playback-resolution').textContent === '1280 × 720',
      null, { timeout: 20_000 });
    console.log('Chrome requested the cold decoder bundle while Jellyfin was still choosing the stream.');
  } finally {
    releaseLookup();
  }
}

async function checkPlayback(page, { quality, width, height }) {
  page.setDefaultTimeout(10_000);
  const pageErrors = [];
  const manifests = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (response.ok() && /^\/assets\/openplay-check-(?:480|720)\.m3u8$/.test(path)) manifests.push(path);
  });

  await page.goto(app.href);
  await page.locator('#playback-quality').selectOption(quality);
  const resolution = page.locator('#playback-resolution');
  assert.equal(await resolution.isVisible(), false);
  await page.getByRole('button', { name: 'Run playback check' }).click();
  await page.waitForFunction(({ width, height }) => {
    const canvas = document.querySelector('.player-panel canvas');
    const state = document.querySelector('.player-panel').dataset.state;
    const draws = Number(document.querySelector('[data-metric=framesDrawn]').textContent);
    return state === 'playing' && canvas.width === width && canvas.height === height && draws >= 45;
  }, { width, height }, { timeout: 20_000 });
  assert.deepEqual([...new Set(manifests)], [`/assets/openplay-check-${height}.m3u8`]);
  assert.match(await page.locator('[data-metric=audioAhead]').textContent(), /Web Audio/);
  assert.equal(await resolution.textContent(), `${width} × ${height}`);
  assert.ok(await resolution.isVisible());
  assert.ok(await resolution.evaluate(label => {
    const bounds = label.getBoundingClientRect();
    const seek = document.querySelector('#seek').getBoundingClientRect();
    return bounds.left >= seek.right && bounds.right <= innerWidth && seek.width >= 44;
  }), 'Resolution and time must leave room for the seek control');

  await page.locator('#toggle').press('Space');
  await page.waitForFunction(() => document.querySelector('.player-panel').dataset.state === 'paused');
  assert.equal(await resolution.textContent(), `${width} × ${height}`);
  const gap = await page.locator('[data-metric=longestFrameGap]').textContent();
  assert.match(gap, /^\d+ ms$/);
  await page.locator('#copy-playback-report').press('Space');
  const report = page.getByRole('textbox', { name: 'Playback report' });
  await report.waitFor();
  const copied = await report.inputValue();
  assert.ok(copied.includes(`Canvas resolution: ${width} × ${height}`));
  assert.ok(copied.includes(`Longest gap between draws: ${gap}`));
  assert.match(copied, /Draw gaps of 250 ms or more: \d+/);
  assert.doesNotMatch(copied, /https?:\/\/|openplay-check-/);
  await page.locator('#stop').press('Space');
  await page.waitForFunction(() => document.querySelector('.player-panel').dataset.state === 'stopped');
  assert.equal(await resolution.isVisible(), false);
  assert.deepEqual(pageErrors, []);
  console.log(`Chrome playback verified at ${width} × ${height}, including Web Audio, pause, and diagnostics.`);
}
