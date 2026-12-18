import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';

// Manual integration test. Use an idle loopback server or SSH tunnel with
// signed-in capture. It plays a real video and can affect watch history.
// node test/stream-soak.mjs http://127.0.0.1:19879 360 VIDEO_ID "Video title"
// SOAK_LOCAL_BUILD=1 substitutes dist/index.html and its entry JS only.
const baseUrl = process.argv[2];
// SOAK_CHECK=1 uses only the installed playback-check clip.
const check = process.env.SOAK_CHECK === '1';
const duration = check ? 8 : Number(process.argv[3] || 360);
const item = {id: process.argv[4], title: process.argv[5]};
const remote = process.env.SOAK_PUBLIC === '1';
if (remote) {
  assert.equal(new URL(baseUrl).origin, baseUrl);
  assert.equal(new URL(baseUrl).protocol, 'https:');
  assert.ok(!process.env.SOAK_LOCAL_BUILD);
} else assert.match(baseUrl, /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
if (!check) {
  assert.ok(Number.isInteger(duration) && duration >= 90 && duration <= 7200);
  assert.match(item.id, /^[A-Za-z0-9_-]{11}$/);
  assert.ok(item.title && item.title.length <= 180);
}
const dir = await mkdtemp(join(tmpdir(), 'openplay-background-'));
const lanArgs = [];
if (process.env.SOAK_LAN_IP) {
  const ip = process.env.SOAK_LAN_IP;
  assert.match(ip, /^192\.168\.\d{1,3}\.\d{1,3}$/);
  lanArgs.push('--host-resolver-rules=MAP ' + new URL(baseUrl).hostname + ' ' + ip);
}
const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  [...lanArgs, '--user-data-dir=' + dir, '--remote-debugging-port=0', '--headless=new', '--mute-audio', '--no-first-run', '--no-default-browser-check', 'about:blank'],
  { stdio: 'ignore' });
const exited = once(chrome, 'exit');
async function until(check) {
  for (let i = 0; i < 250; ++i) {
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
  const js = async expression => (await send('Runtime.evaluate', { expression, userGesture: true, awaitPromise: true, returnByValue: true })).result.value;
  const click = selector => js('document.querySelector(' + JSON.stringify(selector) + ').click()');
  await send('Page.enable');
  await send('Network.enable');
  let segments=0, failures=0, bytes=0;
  socket.addEventListener('message', ({data}) => {
    const event=JSON.parse(data);
    if(event.method !== 'Network.responseReceived') return;
    const r=event.params.response;
    if(!r.url.startsWith(baseUrl+'/capture/')) return;
    if(r.status>=400) failures++;
    if(r.url.endsWith('.m4s') && r.status===200) {
      segments++;
      bytes+=Number(r.headers['content-length'] || r.headers['Content-Length'] || 0);
    }
  });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `const orig = AudioBufferSourceNode.prototype.start;

    window.visibleAgain=window.hiddenAt=window.lastDraw=window.worstDraw=0;
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden) window.hiddenAt=performance.now();
      else if(window.hiddenAt) window.visibleAgain++;
    });
    window.quiet=window.maxQuiet=window.still=window.maxStill=window.changes=0;
    const thumb=document.createElement('canvas');
    thumb.width=16;thumb.height=9;
    const sample=thumb.getContext('2d',{willReadFrequently:true});
    window.copies=window.buffers=window.gaps=window.maxGap=0;
    // Pin one result without touching the account's library. Capture,
    // direct source resolution, segments, audio and controls stay real.
    const realFetch=window.fetch;
    window.fetch=(url,...rest)=>String(url).startsWith('/api/youtube/library?') ?
      Promise.resolve(Response.json({signedIn:true,items:${JSON.stringify(check ? [] : [item])}})) : realFetch.call(window,url,...rest);

    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(...args) {
      const result=draw.apply(this,args);
      if (this.canvas.isConnected) {
        window.copies++; window.drawSize=[this.canvas.width,this.canvas.height];
        const now=performance.now();
        if(window.lastDraw) window.worstDraw=Math.max(window.worstDraw, now-window.lastDraw);
        window.lastDraw=now;
        if(!window.lastThumb || now-window.lastThumb>450) {
          draw.call(sample,this.canvas,0,0,16,9);
          const pixels=sample.getImageData(0,0,16,9).data;
          let hash=0;
          for(let i=0;i<pixels.length;i+=4) hash=(Math.imul(hash,31)+pixels[i])|0;
          if(hash!==window.hash){window.changes++;window.still=0}
          else window.still+=now-window.lastThumb;
          window.maxStill=Math.max(window.still,window.maxStill);
          window.hash=hash;window.lastThumb=now;
        }
      }
      return result;
    };
    AudioBufferSourceNode.prototype.start = function(...args) {
      if(window.output!==this.context)window.end=0;
      window.output=this.context;
      const samples=this.buffer.getChannelData(0);
      let loud=false;
      for(let i=0;i<samples.length;i+=4) if(Math.abs(samples[i])>0.00178){loud=true;break}
      window.quiet=loud?0:window.quiet+this.buffer.duration;
      window.maxQuiet=Math.max(window.maxQuiet,window.quiet);
      const gap=args[0]-window.end;
      if(window.end && gap>0.01){window.gaps++;window.maxGap=Math.max(gap,window.maxGap)}
      window.end=args[0]+this.buffer.duration-(args[1]||0);window.buffers++;
 return orig.apply(this, args); };` });
  if (process.env.SOAK_LOCAL_BUILD) {
    // Run local build with the tunnel origin. Only the app shell is supplied locally.
    const html = await readFile('dist/index.html','utf8');
    const entry = html.match(/src="(\/assets\/index-[\w-]+\.js)"/)[1];
    const source = await readFile('dist'+entry,'utf8');
    const root = new URL(process.argv[2]).origin;
    socket.addEventListener('message', ({ data }) => {
      const event = JSON.parse(data);
      if (event.method !== 'Fetch.requestPaused') return;
      const {requestId, request} = event.params;
      const script = request.url === root+entry;
      socket.send(JSON.stringify({id:++id,method:'Fetch.fulfillRequest',params:{
        requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:script?'text/javascript':'text/html'}],
        body:Buffer.from(script?source:html).toString('base64')
      }}));
    });
    await send('Fetch.enable', {patterns:[{urlPattern:root+'/'},{urlPattern:root+entry}]});
  }
  await send('Page.navigate', { url: process.argv[2] });
  const ready = () => until(() => js("document.querySelector('#playback-check')?.hidden === false"));
  if(remote){
    await until(()=>js('!!document.querySelector("#pin")'));
    assert.equal(await js('location.origin'),baseUrl);
    const pin=(await import('node:fs')).readFileSync(0,'utf8').trim();
    if(!/^\d{5}$/.test(pin)) throw Error('Missing pairing PIN');
    await js('document.querySelector("#pin").value='+JSON.stringify(pin)+';void document.querySelector("form").requestSubmit()');
  }
  await ready();
  const option = "document.querySelector('#background-playback').checked";
  assert.equal(await js(option), true);

  const status = async () => js("fetch('/capture/status',{signal:AbortSignal.timeout(8000)}).then(r=>r.json())");
  assert.ok(['idle','stopped'].includes((await status()).state));
  if (check) {
    await click('#playback-check');
  } else {
    await until(() => js("!document.querySelector('#yt-account-setting').hidden"));
    await js("document.querySelector('#yt-account-playback').checked=true;document.querySelector('#yt-search input').value='soak';document.querySelector('#yt-search').requestSubmit()");
    await until(() => js("!!document.querySelector('.yt-card')"));
    await click('.yt-card');
  }
  try {
    let started, hidden=false, firstHidden, lastHidden, final, finished=false;
    let initialTag, previous, returnedAt;
    const strict = process.env.SOAK_REQUIRE_CAPTURE === '1';
    const start = Date.now();
    while (Date.now()-start < 1000*(duration + (check ? 30 : 150))) {
      await wait(check ? 2000 : 5000);
      const row = await js(`({size:window.drawSize,hidden:document.hidden,hiddenMs:hiddenAt?performance.now()-hiddenAt:0,visibleAgain,changes,maxQuiet,maxStill,worstDraw,frames:copies,audio:window.output?.currentTime,
        gaps:window.gaps, maxGap:window.maxGap,buffers:window.buffers, lead:window.end-window.output?.currentTime,
        state:document.querySelector('.player-panel').dataset.state,msg:document.querySelector('#message').textContent.slice(0,120),
        pos:document.querySelector('#seek').value,native:[...document.querySelectorAll('audio')].map(a=>a.currentTime)})`);
      const now = Date.now();
      if (!started && row.frames>2) started=now;
      const elapsed=started ? Math.round((now-started)/1000) : -1;
      const capture = await status();
      console.log(JSON.stringify({elapsed,wall:Math.round((now-start)/1000),capture:capture.state,segments,failures,bytes,...row}));
      if ((strict || check) && started) {
        if (process.env.SOAK_720 === '1') assert.deepEqual(row.size, [1280,720]);
        if (!check) {
          initialTag ??= capture.tag;
          assert.ok(initialTag && capture.tag === initialTag, 'capture lease changed');
          assert.equal(capture.state, 'ready');
        }
        assert.equal(row.state, 'playing');
        assert.equal(row.gaps, 0, 'Web Audio scheduling gap over 10 ms');
        if (previous) {
          assert.ok(row.frames > previous.frames, 'video stopped');
          assert.ok(row.buffers > previous.buffers, 'audio stopped');
        }
        previous = row;
      }
      if (row.hidden) {
        firstHidden ??= row;
        lastHidden = row;
      }
      final = row;
      if (row.msg.includes('too long')||row.state==='ended'||row.state==='error'||(!started && now-start>85000)) break;
      if (!hidden && elapsed >= (check ? 2 : 20)) {
        await fetch(base+'/json/new?about:blank',{method:'PUT'});
        await until(()=>js('document.hidden'));
        hidden=true;
      }
      if (remote || check) {
        if (hidden && !returnedAt && elapsed > (check ? 3 : 25)) {
          assert.equal(row.visibleAgain,0);
          assert.ok(row.hidden);
          if(row.hiddenMs>=duration*1000) {
            await send('Page.bringToFront');
            returnedAt=Date.now();
          }
        }
        if(returnedAt && now-returnedAt >= (check ? 3500 : 12000)) {finished=true;break;}
      } else {
        if (hidden && elapsed>=duration-40 && row.hidden) await send('Page.bringToFront');
        if (elapsed>=duration) { finished=true; break; }
      }
    }
    assert.ok(finished, 'stream ended or failed before the test duration');
    assert.ok(lastHidden?.frames > firstHidden?.frames, 'no background video progress');
    assert.ok(lastHidden?.buffers > firstHidden?.buffers, 'no background Web Audio progress');
    assert.equal(final.state, 'playing');
    assert.ok(!final.hidden && final.frames > lastHidden.frames, 'no foreground recovery');
    assert.ok(final.buffers > lastHidden.buffers, 'audio did not resume');
  } finally {
    await click('#stop');
    await wait(2500);
    console.log('cleanup', (await status()).state);
  }
  await send('Browser.close');
} finally {
  if (chrome.exitCode === null) chrome.kill();
  await exited;
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
