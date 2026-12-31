import { checkInterface, checkAutoFallback } from './browser-interface.mjs';
import { checkJellyfinOptions, checkIndependentShelves, checkSlowSource } from './browser-jellyfin.mjs';
import { checkControls } from './browser-controls.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { issuePairingPin } from '../tools/public_pairing.mjs';

const upstream = new URL(process.argv[2] || 'http://127.0.0.1:8787');
const pairedLan = process.argv[3] === '--paired-lan';
const directory = pairedLan ? await mkdtemp(path.join(os.tmpdir(), 'openplay-browser-lan-')) : undefined;
let app = upstream;
let gateway;
let browser;
try {
  if (pairedLan) {
    gateway = await startLanGateway();
    app = gateway.origin;
  }
  browser = await chromium.launch({ channel: 'chrome', args: gateway?.browserArgs });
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
      const page = await context.newPage();
      await pairIfNeeded(page);
      await checkPlayback(page, sample);
    } finally {
      await context.close();
    }
  }
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await pairIfNeeded(page);
    await checkDecoderOverlap(page);
    await page.close();
    const decoderPage = await context.newPage();
    await checkDecoderRecovery(decoderPage);
    await decoderPage.close();
    await checkArtworkScheduling(await context.newPage());
    await checkLibraryRecovery(await context.newPage());
    await checkSeriesNavigation(await context.newPage());
    await checkFolderReturn(await context.newPage());
    await checkResumeAndDock(await context.newPage());
    await checkYouTubeRetry(await context.newPage());
    await checkYouTubeJumps(await context.newPage());
    await checkInterface(await context.newPage(), app);
    await checkJellyfinOptions(await context.newPage(), app);
    await checkIndependentShelves(await context.newPage(), app);
    await checkAutoFallback(await context.newPage(), app);
    await checkSlowSource(await context.newPage(), app);
    for (const service of ['jellyfin', 'youtube']) await checkControls(await context.newPage(), app, service);
  } finally {
    await context.close();
  }
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      await gateway?.close();
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}

async function checkFolderReturn(page) {
  page.setDefaultTimeout(5000);
  await page.setViewportSize({ width: 1280, height: 640 });
  const folder = (id, name) => ({ id: id.toString(16).padStart(32, '0'), name, type: 'Series', folder: true });
  const shows = folder(100, 'Shows');
  const offsets = [];
  await page.route('**/api/jellyfin/me', route => route.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?*', route => {
    const query = new URL(route.request().url()).searchParams;
    const parent = query.get('parent');
    if (!parent) return route.fulfill({ json: { libraries: [shows], items: [] } });
    if (parent !== shows.id) return route.fulfill({ json: { items: [folder(101, 'Season one')] } });
    const start = Number(query.get('start'));
    offsets.push(start);
    const items = Array.from({ length: 30 }, (_, i) => folder(start + i, 'Show ' + (start + i)));
    return route.fulfill({ json: { items, next: start + 30 } });
  });
  await page.goto(app.href);
  await page.locator('nav [data-tab=jellyfin]').click();
  await page.getByText('Shows', { exact: true }).click();
  await page.locator('#jf-more').click();
  await page.getByText('Show 59', { exact: true }).click();
  await page.getByText('Season one').waitFor();
  await page.setViewportSize({ width: 320, height: 640 });
  assert.equal(await page.locator('#jf-catalogue-nav button:visible').count(), 3);
  assert.ok((await page.locator('#jf-catalogue-nav').boundingBox()).height <= 64);
  await page.locator('#jf-back').click();
  await page.getByText('Show 0', { exact: true }).waitFor();
  assert.deepEqual(offsets, [0, 30]);
  assert.equal(await page.locator('.jf-card:focus strong').textContent(), 'Show 59');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 640 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const bar = await page.locator('#jf-catalogue-nav').boundingBox();
    const header = await page.locator('.topbar').boundingBox();
    assert.ok(Math.abs(bar.y - (header.y + header.height)) < 1);
    assert.ok(bar.height <= 64);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.locator('#jf-top').click();
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.locator('#jf-more').click();
  await page.getByText('Show 89', { exact: true }).waitFor();
  assert.deepEqual(offsets, [0, 30, 60]);
  await page.locator('#jf-home').click();
  await page.getByText('Shows', { exact: true }).click();
  await page.getByText('Show 0', { exact: true }).waitFor();
  assert.deepEqual(offsets, [0, 30, 60, 0]);
  assert.equal(await page.locator('.jf-card').count(), 30);
  await page.close();
}

async function checkSeriesNavigation(page) {
  page.setDefaultTimeout(8000);
  const library = 'a'.repeat(32), group = 'b'.repeat(32), series = 'c'.repeat(32);
  const folder = (id, name, type) => ({ id, name, type, folder: true });
  const children = new Map([
    [library, folder(group, 'British Crime & Drama', 'BoxSet')],
    [group, folder(series, 'Fixture series', 'Series')],
    [series, folder('d'.repeat(32), 'Season 01', 'Season')],
  ]);
  await page.route('**/api/jellyfin/me', route => route.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?*', route => {
    const params = new URL(route.request().url()).searchParams;
    const item = children.get(params.get('parent'));
    if (params.get('parent') === library) {
      return route.fulfill({ json: { items: [item, folder('e'.repeat(32), 'Classics', 'BoxSet'),
        folder('f'.repeat(32), 'Still Running', 'BoxSet')] } });
    }
    return route.fulfill({ json: item ? { items: [item] } : {
      shelf: params.get('shelf'), libraries: [{ ...folder(library, 'Collections', 'CollectionFolder'), collections: true }], items: [],
    } });
  });
  await page.route('**/api/jellyfin/search?*', route => route.fulfill({ json: {
    items: [{ Id: series, Name: 'Outside library', Type: 'Series' }],
  } }));
  await page.goto(app.href);
  await page.locator('nav [data-tab=jellyfin]').click();
  await page.getByText('Still Running', { exact: true }).waitFor();
  const labels = await page.locator('body').innerText();
  assert.ok(labels.indexOf('Still Running') < labels.indexOf('Classics') &&
    labels.indexOf('Classics') < labels.indexOf('British Crime & Drama'));
  await page.getByText('British Crime & Drama', { exact: true }).click();
  await page.getByText('Fixture series', { exact: true }).click();
  await page.getByText('Season 01', { exact: true }).waitFor();
  await page.getByLabel('Search Jellyfin').fill('Outside library');
  await page.locator('#jf-search button').click();
  await page.getByText('Outside library', { exact: true }).click();
  await page.getByText('Season 01', { exact: true }).waitFor();
  await page.close();
}

async function checkResumeAndDock(page) {
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let loads = 0;
  let opens = 0;
  const releases = [];
  const item = { id: 'c'.repeat(32), name: 'A very long fixture title '.repeat(5), type: 'Movie', resumeAt: 22, duration: 60 };
  await page.route('**/api/jellyfin/me', route => route.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?shelf=libraries', route => ++loads === 1
    ? route.fulfill({ status: 502, json: { error: 'Catalogue temporarily unavailable.' } })
    : route.fulfill({ json: { libraries: [], items: [], continuing: [item] } }));
  await page.route('**/api/jellyfin/playback/*', route => route.fulfill({ json: {
    streamUrl: '/assets/openplay-check-720.m3u8', duration: 60, sourceIndex: 0, sourceHeight: 720,
    grant: String(++opens).padStart(32, '0'),
  } }));
  await page.route('**/api/jellyfin/release', route => {
    releases.push(route.request().postDataJSON().grant);
    return route.fulfill({ json: { ok: true } });
  });
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll('.controls button, #playback-resolution')].every(element => {
      const { width, left, right } = element.getBoundingClientRect();
      return !width || (left >= 0 && right <= innerWidth);
    }));
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(app.href);
  await page.locator('nav [data-tab=jellyfin]').click();
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.getByText('Continue watching').waitFor();
  assert.equal(await page.locator('#jf-status').textContent(), '');
  assert.equal(await page.locator('.jf-continuing progress').getAttribute('value'), '22');
  assert.ok(await fits());
  await page.getByRole('button', { name: /Resume at 0:22/ }).click();
  await page.locator('#playback-resolution').waitFor();
  assert.ok(Number(await page.locator('#seek').inputValue()) >= 350);
  assert.ok(await fits());
  await page.locator('#toggle').click();
  await page.waitForFunction(() => document.querySelector('.player-panel').dataset.state === 'paused');
  const before = Number(await page.locator('#seek').inputValue());
  const zoom = page.getByRole('combobox', { name: 'Movie zoom' });
  assert.equal(await zoom.inputValue(), '1');
  const screen = await page.locator('.screen').boundingBox();
  const toolbar = await page.locator('.player-toolbar').boundingBox();
  await zoom.selectOption('1.2');
  const enlarged = await page.locator('.screen canvas').boundingBox();
  for (const axis of ['width', 'height']) {
    assert.ok(Math.abs(enlarged[axis] - screen[axis] * 1.2) < 1);
  }
  assert.ok(Math.abs(enlarged.x - screen.x + screen.width * 0.1) < 1);
  assert.ok(Math.abs(enlarged.y - screen.y + screen.height * 0.1) < 1);
  assert.deepEqual(await page.locator('.player-toolbar').boundingBox(), toolbar);
  assert.equal(Number(await page.locator('#seek').inputValue()), before);
  await zoom.evaluate(control => control.blur());
  await page.getByRole('button', { name: 'Forward 10 seconds' }).click();
  assert.ok(Number(await page.locator('#seek').inputValue()) >= before + 165);
  await page.keyboard.press('ArrowLeft');
  assert.ok(Math.abs(Number(await page.locator('#seek').inputValue()) - before) <= 2);
  assert.equal(opens, 1, 'paused skips must not start an encoder');
  await page.locator('#theater').click();
  assert.equal(await zoom.isVisible(), false);
  assert.equal(await page.locator('.screen canvas').evaluate(el => getComputedStyle(el).transform), 'none');
  for (const width of [320, 390, 720, 1280]) {
    await page.setViewportSize({ width, height: 640 });
    assert.ok(await fits(), 'docked player must fit ' + width);
    assert.equal(await page.locator('#toggle').evaluate(button => {
      const rect = button.getBoundingClientRect();
      return rect.top > innerHeight - 120 && rect.bottom <= innerHeight;
    }), true);
  }
  await page.locator('#toggle').click();
  await page.locator('.theater #playback-resolution').waitFor();
  assert.equal(await zoom.inputValue(), '1.2');
  await zoom.selectOption('1');
  assert.deepEqual(await page.locator('.screen canvas').boundingBox(), await page.locator('.screen').boundingBox());
  assert.equal(opens, 2);
  assert.equal(releases.length, 1);
  await page.locator('#stop').click();
  await page.locator('.player-panel.has-playback').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  await page.close();
  console.log('Chrome retried the catalogue, resumed Jellyfin, skipped while paused and used the compact player at four widths.');
}

async function checkYouTubeJumps(page) {
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 1280, height: 640 });
  await page.route('**/api/youtube/search?*', route => route.fulfill({ json: {
    items: [{ id: 'abcdefghijk', title: 'Jump fixture', duration: 60 }],
  } }));
  await page.route('https://i.ytimg.com/**', route => route.abort());
  await page.route('**/api/youtube/streams/*', route => route.fulfill({ json: {
    streamUrl: '/assets/openplay-check-480.m3u8', height: 480, duration: 60,
  } }));
  await page.goto(app.href);
  await page.getByLabel('Search YouTube').fill('jump');
  await page.locator('#yt-search button').click();
  await page.getByText('Jump fixture', { exact: true }).first().click();
  await page.locator('.player-panel[data-state="playing"]').waitFor();
  const preview = await page.evaluate(() => {
    const panel = document.querySelector('.player-panel');
    window.jumpLoads = 0;
    new MutationObserver(() => {
      if (panel.dataset.state === 'loading') window.jumpLoads++;
    }).observe(panel, { attributes: true, attributeFilter: ['data-state'] });
    const forward = document.querySelector('#skip-forward');
    forward.click();
    forward.click();
    forward.click();
    return Number(document.querySelector('#seek').value);
  });
  assert.ok(preview >= 500 && preview < 550, 'Three taps should immediately preview +30 seconds, got ' + preview);
  await page.waitForFunction(() => window.jumpLoads && document.querySelector('.player-panel').dataset.state === 'playing');
  assert.equal(await page.evaluate(() => window.jumpLoads), 1);
  await page.locator('#toggle').click();
  const paused = Number(await page.locator('#seek').inputValue());
  assert.ok(paused >= 500 && paused < 600);
  await page.locator('.screen').dblclick({ position: { x: 160, y: 260 } });
  assert.ok(Math.abs(Number(await page.locator('#seek').inputValue()) - paused + 167) <= 2);
  assert.equal(await page.evaluate(() => window.jumpLoads), 1);
  await page.locator('#toggle').click();
  await page.locator('.player-panel[data-state="playing"]').waitFor();
  const beforePause = await page.evaluate(() => {
    const seek = document.querySelector('#seek');
    const start = Number(seek.value);
    document.querySelector('#skip-forward').click();
    document.querySelector('#toggle').click();
    return start;
  });
  await page.locator('.player-panel[data-state="paused"]').waitFor();
  assert.ok(Math.abs(Number(await page.locator('#seek').inputValue()) - beforePause - 167) <= 2);
  assert.equal(await page.locator('.screen').getAttribute('data-jump'), null);
  await page.locator('#toggle').click();
  await page.locator('.player-panel[data-state="playing"]').waitFor();
  await page.evaluate(() => {
    document.querySelector('#skip-back').click();
    document.querySelector('#stop').click();
  });
  await page.locator('.player-panel[data-state="stopped"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('.screen').getAttribute('data-jump'), null);
  await page.close();
  console.log('Chrome combined three YouTube jumps into one seek and handled double-tap, pause and stop.');
}

async function checkYouTubeRetry(page) {
  page.setDefaultTimeout(10_000);
  let requests = 0;
  await page.route('**/api/jellyfin/me', route => route.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?shelf=libraries', route => route.fulfill({ json: { libraries: [], items: [] } }));
  await page.route('**/api/jellyfin/logout', route => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/youtube/search?*', route => route.fulfill({ json: {
    items: [{ id: 'abcdefghijk', title: 'Long fixture', duration: 7384 }],
  } }));
  await page.route('https://i.ytimg.com/**', route => route.abort());
  await page.route('**/api/youtube/streams/*', route => ++requests === 1
    ? route.fulfill({ status: 503, json: { error: 'Fixture busy' } })
    : route.fulfill({ json: { streamUrl: '/assets/openplay-check-480.m3u8', height: 480, duration: 60 } }));
  await page.goto(app.href);
  await page.getByLabel('Search YouTube').fill('test');
  await page.locator('#yt-search button').click();
  await page.getByText('2:03:04').click();
  await page.getByText('Fixture busy', { exact: true }).waitFor();
  await page.locator('#toggle').click();
  await page.locator('#playback-resolution').waitFor();
  assert.equal(requests, 2);
  await page.locator('#theater').click();
  await page.locator('nav [data-tab=jellyfin]').click();
  await page.locator('#logout').click();
  await page.locator('#signin').waitFor();
  assert.equal(await page.locator('.player-panel').getAttribute('data-state'), 'playing');
  await page.locator('#stop').click();
  await page.close();
  console.log('Chrome recovered a failed YouTube lookup with Play and displayed movie-length timestamps.');
}

async function checkLibraryRecovery(page) {
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 390, height: 620 });
  const offsets = [];
  let lookups = 0;
  await page.route('**/api/jellyfin/catalogue?parent=*', route => route.fulfill({ json: {
    items: [{ id: 'd'.repeat(32), name: 'Season one', type: 'Season', folder: true }],
  } }));
  await page.route('**/api/jellyfin/me', route => route.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?shelf=libraries', route => route.fulfill({ json: {
    libraries: [], items: [{ id: 'a'.repeat(32), name: 'Recently added movie', type: 'Movie' }],
  } }));
  await page.route('**/api/jellyfin/search?*', route => {
    const query = new URL(route.request().url()).searchParams;
    offsets.push([query.get('q'), query.get('start')]);
    const first = query.get('start') === '0';
    const items = [{
      Id: (first ? 'a' : 'b').repeat(32), Name: first ? 'Pilot' : 'Finale', Type: 'Episode',
      SeriesName: 'Example', IndexNumber: first ? 1 : 2, ParentIndexNumber: 2, image: first,
    }];
    if (!first) items.push({ Id: 'c'.repeat(32), Name: 'Example series', Type: 'Series' });
    return route.fulfill({ json: { next: first ? 1 : null, items } });
  });
  await page.route('**/api/jellyfin/poster/*', route => route.fulfill({ status: 404 }));
  await page.route('**/api/jellyfin/playback/*', route => ++lookups === 1
    ? route.fulfill({ status: 502, json: { error: 'Temporary lookup failure' } })
    : route.fulfill({ json: {
      streamUrl: '/assets/openplay-check-720.m3u8', duration: 60, sourceIndex: 0, sourceHeight: 720,
    } }));
  await page.goto(app.href);
  await page.locator('nav [data-tab=jellyfin]').click();
  await page.getByText('Recently added movie').waitFor();
  assert.equal(await page.locator('#jf-status').textContent(), '');
  await page.getByLabel('Search Jellyfin').fill('two words');
  const poster = page.waitForResponse(response => response.url().includes('/api/jellyfin/poster/'));
  await page.locator('#jf-search button').click();
  await poster;
  await page.locator('#jf-more').click();
  await page.getByText('Finale').waitFor();
  assert.deepEqual(offsets, [['two words', '0'], ['two words', '1']]);
  assert.equal(await page.locator('.jf-card').count(), 3);
  await page.getByText('Example series').click();
  await page.getByText('Season one').waitFor();
  assert.equal(await page.locator('#jf-back').isVisible(), true);
  await page.locator('#jf-back').click();
  await page.getByText('Finale').waitFor();
  assert.equal(await page.locator('.jf-card:focus strong').textContent(), 'Example series');
  assert.deepEqual(offsets, [['two words', '0'], ['two words', '1']]);
  assert.equal(await page.locator('#jf-more').isVisible(), false);
  assert.equal(await page.locator('.jf-card small').first().textContent(), 'Example · S2 E1');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByText('Pilot').click();
  await page.getByText(/Temporary lookup failure/).waitFor();
  await page.locator('#toggle').press('Space');
  await page.waitForFunction(() => document.querySelector('.player-panel').dataset.state === 'playing');
  assert.equal(lookups, 2);
  await page.locator('#stop').press('Space');
  await page.close();
  console.log('Chrome paged Jellyfin search, handled missing art and retried a failed lookup with Play.');
}

async function checkArtworkScheduling(page) {
  await page.setViewportSize({ width: 1280, height: 1800 });
  const items = Array.from({ length: 8 }, (_, index) => ({
    id: index.toString(16).padStart(32, 'a'), name: 'Artwork fixture ' + index, type: 'Movie', image: true,
  }));
  const release = Promise.withResolvers();
  const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  let requests = 0;
  await page.route('**/api/jellyfin/me', route => route.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?shelf=libraries', route => route.fulfill({ json: { libraries: [], items } }));
  await page.route('**/api/jellyfin/playback/*', route => route.fulfill({
    json: { streamUrl: '/assets/openplay-check-720.m3u8', duration: 60, sourceIndex: 0, sourceHeight: 720 },
  }));
  await page.route('**/api/jellyfin/poster/*', async route => {
    requests++;
    await release.promise;
    await route.fulfill({ contentType: 'image/gif', body: image });
  });
  try {
    await page.goto(app.href);
    await page.locator('nav [data-tab=jellyfin]').click();
    await page.waitForFunction(() => document.querySelectorAll('.jf-card img[src]').length >= 4);
    assert.equal(await page.locator('.jf-card img').count(), 8);
    assert.equal(await page.locator('.jf-card img[src]').count(), 4);
    const priority = await page.locator('.jf-card img[src]').first().evaluate(img => img.fetchPriority);
    assert.equal(priority, 'low');
    await page.getByRole('button', { name: 'Artwork fixture 0' }).click();
    await page.waitForFunction(() => document.querySelector('.player-panel').dataset.state === 'playing');
    release.resolve();
    await page.waitForFunction(() => [...document.querySelectorAll('.jf-card img')].filter(img => img.naturalWidth).length === 4);
    assert.equal(await page.locator('.jf-card img[src]').count(), 4);
    await page.getByRole('button', { name: 'Back to library' }).press('Space');
    await page.waitForFunction(() => [...document.querySelectorAll('.jf-card img')].filter(img => img.naturalWidth).length === 8);
    assert.equal(requests, 8);
    console.log('Chrome limited artwork to four requests at once and resumed queued images after leaving theater mode.');
  } finally {
    release.resolve();
  }
}

async function checkDecoderRecovery(page) {
  await page.addInitScript(() => {
    const NativeDecoder = window.VideoDecoder;
    window.injectedDecoderError = null;
    window.requestedDecoderPreferences = [];
    window.VideoDecoder = class extends NativeDecoder {
      constructor(init) {
        let preference;
        super({ ...init, output(frame) {
          init.output(frame);
          const draws = Number(document.querySelector('[data-metric=framesDrawn]')?.textContent);
          if (preference === 'prefer-hardware' && window.injectedDecoderError === null && draws >= 45) {
            window.injectedDecoderError = Number(document.querySelector('#seek').value);
            init.error(new DOMException('Simulated video decoder failure during playback.', 'EncodingError'));
          }
        } });
        this.recordPreference = value => { preference = value; };
      }

      configure(config) {
        this.recordPreference(config.hardwareAcceleration);
        window.requestedDecoderPreferences.push(config.hardwareAcceleration);
        // Keep the injected failure independent of GPU availability on the CI host.
        super.configure({ ...config, hardwareAcceleration: 'no-preference' });
      }
    };
  });
  await page.goto(app.href);
  await page.locator('#settings-open').click();
  await page.locator('#playback-quality').selectOption('720p30');
  await page.getByRole('button', { name: 'Run playback check' }).click();
  try {
    await page.waitForFunction(() => window.injectedDecoderError > 0 &&
      document.querySelector('[data-metric=decoder]').textContent === 'Browser default after decoder error' &&
      document.querySelector('.player-panel').dataset.state === 'playing' &&
      Number(document.querySelector('[data-metric=framesDrawn]').textContent) >= 15, null, { timeout: 15_000 });
  } catch (error) {
    const state = await page.evaluate(() => ({
      requested: window.requestedDecoderPreferences, injectedAt: window.injectedDecoderError,
      decoder: document.querySelector('[data-metric=decoder]').textContent,
      frames: document.querySelector('[data-metric=framesDrawn]').textContent,
      playback: document.querySelector('.player-panel').dataset.state,
      message: document.querySelector('#message').textContent,
    }));
    throw new Error('Decoder recovery did not complete. ' + JSON.stringify(state), { cause: error });
  }
  const preferences = await page.evaluate(() => window.requestedDecoderPreferences);
  assert.ok(preferences.includes('prefer-hardware'));
  assert.ok(preferences.lastIndexOf('no-preference') > preferences.indexOf('prefer-hardware'));
  const position = Number(await page.locator('#seek').inputValue());
  assert.ok(position >= await page.evaluate(() => window.injectedDecoderError));
  assert.equal(await page.locator('#playback-resolution').textContent(), '1280 × 720');
  await page.locator('#stop').press('Space');
  await page.waitForFunction(() => document.querySelector('.player-panel').dataset.state === 'stopped');
  console.log('Chrome resumed 720p at the current position after a simulated decoder failure during playback.');
}

async function pairIfNeeded(page) {
  if (!gateway) return;
  await page.goto(app.href);
  assert.equal(page.url(), new URL('/pair', app).href);
  assert.equal(await page.evaluate(() => isSecureContext), true);
  const pin = issuePairingPin(gateway.pairing);
  await page.getByLabel('Pairing PIN').fill(pin);
  await Promise.all([
    page.waitForURL(app.href, { timeout: 10_000 }),
    page.getByRole('button', { name: 'Pair this browser' }).click(),
  ]);
  const cookie = (await page.context().cookies(app.href)).find(entry => entry.name === '__Host-openplay-lan');
  assert.ok(cookie?.secure && cookie.httpOnly);
}

async function startLanGateway() {
  assert.equal(upstream.hostname, '127.0.0.1', 'The paired smoke test requires a loopback app.');
  const dns = 'openplay.example.test';
  const cert = path.join(directory, 'fixture.crt');
  const key = path.join(directory, 'fixture.key');
  const pairing = path.join(directory, 'pairing');
  const openssl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + dns, '-addext', 'subjectAltName=DNS:' + dns, '-keyout', key, '-out', cert],
  { encoding: 'utf8', timeout: 5000 });
  if (openssl.error) throw openssl.error;
  assert.equal(openssl.status, 0, openssl.stderr);
  const publicKey = new X509Certificate(await readFile(cert)).publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(publicKey).digest('base64');
  issuePairingPin(pairing);

  const reserve = net.createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
  const host = `${dns}:${port}`;
  const child = spawn(process.execPath, ['tools/public_gateway.mjs'], {
    env: { ...process.env, OPENPLAY_PUBLIC_AUTH_MODE: '', OPENPLAY_LAN_HOST: host, OPENPLAY_LAN_BIND: '127.0.0.1',
      OPENPLAY_LAN_TLS_CERT: cert, OPENPLAY_LAN_TLS_KEY: key, OPENPLAY_PAIRING_DIRECTORY: pairing,
      OPENPLAY_APP_PORT: upstream.port || '80' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  const close = async () => { child.kill(); await exited; };
  try {
    await once(child, 'spawn');
    const [message] = await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }),
      exited.then(() => { throw new Error('LAN gateway exited during startup'); }),
    ]);
    assert.match(message.toString(), /LAN HTTPS gateway listening/);
  } catch (error) {
    await close();
    throw error;
  }
  return { origin: new URL(`https://${host}`), pairing, close, browserArgs: [
    `--host-resolver-rules=MAP ${dns} 127.0.0.1`,
    // Trust only the disposable certificate key in this Chrome process.
    `--ignore-certificate-errors-spki-list=${fingerprint}`,
  ] };
}

async function checkDecoderOverlap(page) {
  const scripts = new Set();
  const grant = 'a'.repeat(32);
  const releaseRequests = [];
  const openings = [];
  await page.route('**/api/jellyfin/release', route => {
    releaseRequests.push(route.request().postDataJSON().grant);
    return releaseRequests.length === 1 ?
      route.fulfill({ status: 502, json: { error: 'Jellyfin cleanup was not confirmed.' } }) :
      route.fulfill({ json: { ok: true } });
  });
  page.on('request', request => {
    if (request.resourceType() === 'script') scripts.add(request.url());
  });
  await page.route('**/api/jellyfin/me', route => route.fulfill({ json: { user: { name: 'Fixture' } } }));
  await page.route('**/api/jellyfin/catalogue?shelf=libraries', route => route.fulfill({ json: {
    libraries: [], items: [{ id: 'a'.repeat(32), name: 'Cold-start fixture', type: 'Movie' }],
  } }));
  let releaseLookup;
  const heldLookup = new Promise(resolve => { releaseLookup = resolve; });
  await page.route('**/api/jellyfin/playback/*', async route => {
    await heldLookup;
    const saver = new URL(route.request().url()).searchParams.get('quality') === '480';
    openings.push({ saver, releases: releaseRequests.length });
    await route.fulfill({ json: {
      streamUrl: `/assets/openplay-check-${saver ? 480 : 720}.m3u8`, duration: 60,
      sourceIndex: 0, sourceHeight: saver ? 480 : 720, grant,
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
    await page.locator('#stop').press('Space');
    await page.getByText('Jellyfin cleanup was not confirmed.', { exact: true }).waitFor({ timeout: 8000 });
    const retried = page.waitForResponse(response => response.url().endsWith('/api/jellyfin/release') && response.ok());
    await page.locator('#settings-open').click();
    await page.getByRole('button', { name: 'Run playback check' }).click();
    await retried;
    await page.waitForFunction(() => document.querySelector('.player-panel').dataset.state === 'playing');
    assert.deepEqual(releaseRequests, [grant, grant]);
    console.log('Chrome retried Jellyfin cleanup before starting the next playback.');
    await page.setViewportSize({ width: 390, height: 620 });
    await page.goto(app.href);
    await page.locator('#settings-open').click();
    await page.locator('#playback-quality').selectOption('720p30');
    await page.locator('#settings [data-close]').click();
    await page.locator('nav [data-tab=jellyfin]').click();
    await card.click();
    const lowerQuality = page.getByRole('button', { name: 'Switch to 480p' });
    await page.waitForFunction(() => Number(document.querySelector('#seek').value) >= 45);
    const beforeSwitch = Number(await page.locator('#seek').inputValue());
    assert.ok(await lowerQuality.evaluate(button => {
      return [button, document.querySelector('#theater')].every(control => {
        const { height, width, left, right } = control.getBoundingClientRect();
        return height >= 44 && width >= 44 && left >= 0 && right <= innerWidth;
      });
    }));
    await lowerQuality.press('Space');
    await page.waitForFunction(() => document.querySelector('#playback-resolution').textContent === '854 × 480');
    assert.equal(openings.at(-1).saver, true);
    assert.equal(openings.at(-1).releases, 3);
    assert.ok(Number(await page.locator('#seek').inputValue()) >= beforeSwitch - 1);
    assert.equal(await page.locator('#playback-quality').inputValue(), '720p30');
    assert.equal(await lowerQuality.isVisible(), false);
    console.log('Chrome switched Jellyfin playback to 480p from the current position and kept the saved 720p preference.');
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
  await page.locator('#settings-open').click();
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
  assert.equal(await page.getByRole('button', { name: 'Switch to 480p' }).isVisible(), false);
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
  assert.match(copied, /Media requests: [1-9]\d*/);
  assert.match(copied, /Failed requests: 0/);
  assert.match(copied, /Audio buffers with sound \/ scheduled: [1-9]\d* \/ [1-9]\d*/);
  assert.match(copied, /Audio gaps over 10 ms · longest: 0 · 0 ms/);
  assert.match(copied, /Longest wait for headers: \d+ ms/);
  assert.ok(copied.includes(`Longest gap between draws: ${gap}`));
  assert.match(copied, /Draw gaps of 250 ms or more: \d+/);
  assert.match(copied, /Average canvas draw rate: [1-9]\d?\.\d fps/);
  assert.match(copied, /Measured playback time: [1-9]\d?\.\d s/);
  assert.doesNotMatch(copied, /https?:\/\/|openplay-check-/);
  await page.locator('#stop').press('Space');
  await page.waitForFunction(() => document.querySelector('.player-panel').dataset.state === 'stopped');
  assert.equal(await resolution.isVisible(), false);
  assert.deepEqual(pageErrors, []);
  console.log(`Chrome playback verified at ${width} × ${height}, including Web Audio, pause, and diagnostics.`);
}
