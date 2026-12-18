import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';

// Playwright forces focus emulation. Use a temporary Chrome profile so
// document.hidden and background throttling reflect a real tab switch.
const dir = await mkdtemp(join(tmpdir(), 'openplay-background-'));
const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ['--user-data-dir=' + dir, '--remote-debugging-port=0', '--mute-audio', '--no-first-run', '--no-default-browser-check', 'about:blank'],
  { stdio: 'ignore' });
const exited = once(chrome, 'exit');
async function until(check) {
  for (let i = 0; i < 100; ++i) {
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
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `const orig = AudioBufferSourceNode.prototype.start;
    window.copies = 0;
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(...args) {
      if (this.canvas.isConnected) window.copies++;
      return draw.apply(this, args);
    };
    AudioBufferSourceNode.prototype.start = function(...args) { window.output = this.context; return orig.apply(this, args); };` });
  await send('Page.navigate', { url: process.argv[2] || 'http://127.0.0.1:8787' });
  const ready = () => until(() => js("document.querySelector('#playback-check')?.hidden === false"));
  await ready();
  const option = "document.querySelector('#background-playback').checked";
  assert.equal(await js(option), true);
  const sample = () => js(`({ time: output.currentTime, audio: output.state, hidden: document.hidden,
    progress: +document.querySelector('#seek').value, state: document.querySelector('.player-panel').dataset.state,
    frames: window.copies })`);
  await click('#playback-check');
  await state('playing');
  await wait(2000);
  const before = await sample();
  const { windowId } = await send('Browser.getWindowForTarget');
  const setHidden = async hidden => {
    await send('Browser.setWindowBounds', { windowId, bounds: { windowState: hidden ? 'minimized' : 'normal' } });
    if (!hidden) await send('Page.bringToFront');
    await until(async () => await js('document.hidden') === hidden);
  };
  await setHidden(true);
  await wait(25000);
  const hidden = await sample();
  console.log({ before, hidden });
  assert.ok(hidden.frames > before.frames + 30, 'canvas must advance in the background');
  assert.equal(hidden.state, 'playing');
  assert.equal(hidden.audio, 'running');
  assert.ok(hidden.time > before.time + 23 && hidden.progress > before.progress + 330);
  await setHidden(false);
  await until(async () => (await sample()).frames > hidden.frames + 10);
  assert.ok((await sample()).progress >= hidden.progress);
  await click('#toggle');
  await state('paused');
  await setHidden(true);
  await wait(500);
  await setHidden(false);
  await state('paused');
  await click('#background-playback');
  await send('Page.reload');
  await wait(500);
  await ready();
  assert.equal(await js(option), false);
  await click('#playback-check');
  await state('playing');
  await setHidden(true);
  await state('paused');
  await setHidden(false);
  await state('paused');
  console.log('Background audio, video return, manual pause and saved opt-out passed.');
  await send('Browser.close');
} finally {
  if (chrome.exitCode === null) chrome.kill();
  await exited;
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
