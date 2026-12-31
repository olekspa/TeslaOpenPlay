import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createJellyfinHls, rewriteJellyfinPlaylist, normalizeJellyfinFragment } from '../jellyfin-hls.mjs';

test('Jellyfin HLS accepts either UUID spelling and retains item and origin containment', () => {
  const base = 'https://jellyfin.example.test';
  const id = '1234567890abcdef1234567890abcdef';
  const prefix = '/videos/12345678-90ab-cdef-1234-567890abcdef/';
  const key = 'a'.repeat(32);
  const grant = createJellyfinHls(base, id, key, prefix + 'master.m3u8?api_key=fixture&videoBitrate=3000000&AudioBitrate=128000');
  const manifest = new URL([...grant.play.resources.values()][0]);
  assert.equal(manifest.origin + manifest.pathname, base + prefix + 'master.m3u8');
  assert.deepEqual(Object.fromEntries(manifest.searchParams), {
    MaxWidth: '1280', MaxHeight: '720', VideoBitRate: '3000000', AudioBitRate: '128000', EnableSubtitlesInManifest: 'false',
  });
  assert.throws(() => createJellyfinHls(base, id, key, '/videos/' + 'a'.repeat(32) + '/master.m3u8'), /unsupported/);
  assert.throws(() => createJellyfinHls(base, id, key, 'https://other.example.test' + prefix + 'master.m3u8'), /unsupported/);
});

test('playlist resources replace mixed-case identity and drop tokens without losing repeated options', async () => {
  const id = 'a'.repeat(32);
  const path = '/videos/' + id + '/main.m3u8';
  const { play } = createJellyfinHls('https://example.test', id, 'b'.repeat(32), path, {
    deviceId: 'fixture', playSessionId: id,
  });
  const body = '#EXTM3U\npart.m4s?A=1&API_KEY=private&DEVICEID=old&A=2&Access_Token=private&PlaySessionId=old\n';
  const result = await rewriteJellyfinPlaylist(new Response(body), 'https://example.test' + path, play);
  const key = result.trim().split('/').at(-1);
  const target = new URL(play.resources.get(key));
  assert.deepEqual([...target.searchParams], [['A', '1'], ['A', '2'], ['DeviceId', 'fixture'], ['PlaySessionId', id]]);
  assert.doesNotMatch(result, /private|old/);
});

test('movie-length Jellyfin playlists with long segment queries fit within a bounded buffer', async () => {
  const base = 'https://example.test';
  const id = 'a'.repeat(32);
  const path = '/videos/' + id + '/main.m3u8';
  const { play } = createJellyfinHls(base, id, 'b'.repeat(32), path);
  const params = 'api_key=private&options=' + 'x'.repeat(780);
  const body = '#EXTM3U\n' + Array.from({ length: 1700 }, (_, i) =>
    '#EXTINF:4,\n' + i + '.m4s?' + params + '\n').join('') + '#EXT-X-ENDLIST\n';
  assert.ok(Buffer.byteLength(body) > 1024 * 1024);
  const rewritten = await rewriteJellyfinPlaylist(new Response(body), base + path, play);
  assert.equal(rewritten.match(/\.m4s\n/g).length, 1700);
  assert.equal(play.resources.size, 1701);
  assert.doesNotMatch(rewritten, /private|options/);
  await assert.rejects(rewriteJellyfinPlaylist(new Response(body.repeat(4)), base + path, play), /too large/);
  assert.equal(play.resources.size, 1701);
});

test('Jellyfin fMP4 corrects wrapped encoder preroll without changing payloads or valid timestamps', async () => {
  const box = (type, ...parts) => {
    const bytes = Buffer.concat([Buffer.alloc(8), ...parts]);
    bytes.writeUInt32BE(bytes.length);
    bytes.write(type, 4);
    return bytes;
  };
  const stamp = value => {
    const bytes = Buffer.alloc(12);
    bytes[0] = 1;
    bytes.writeBigInt64BE(value, 4);
    return box('tfdt', bytes);
  };
  const fragment = value => Buffer.concat([
    box('styp', Buffer.alloc(8)),
    box('moof', box('traf', stamp(0n)), box('traf', stamp(value))),
    box('mdat', stamp(-2048n), Buffer.alloc(90000)),
  ]);
  const normalize = async bytes => {
    const parts = [bytes.subarray(0, 9), bytes.subarray(9, 80), bytes.subarray(80)];
    return Buffer.concat(await Array.fromAsync(normalizeJellyfinFragment(parts)));
  };
  assert.deepEqual(await normalize(fragment(-2048n)), fragment(0n));
  const original = fragment(-2048n);
  const boundary = original.indexOf('mdat') + 4;
  let bytesRead = 0;
  async function* splitHeader() {
    for (const chunk of [original.subarray(0, boundary - 1), original.subarray(boundary - 1, boundary),
      original.subarray(boundary)]) {
      bytesRead += chunk.length;
      yield chunk;
    }
  }
  const stream = normalizeJellyfinFragment(splitHeader());
  const prefix = (await stream.next()).value;
  assert.equal(bytesRead, boundary, 'no payload read needed before forwarding a corrected header');
  assert.deepEqual(Buffer.concat([prefix, ...await Array.fromAsync(stream)]), fragment(0n));
  for (const value of [188408n, 380944n, -99999999n]) {
    assert.deepEqual(await normalize(fragment(value)), fragment(value));
  }
  const truncated = fragment(-2048n).subarray(0, 76);
  assert.deepEqual(await normalize(Buffer.from(truncated)), truncated);
});

test('authenticated proxy, session and SponsorBlock contracts', { timeout: 20000 }, async t => {
  let seenRange, seenAuth, seenMediaQuery, approved = false;
  let holdQuickConnect = false;
  const quickConnectStarted = Promise.withResolvers();
  const finishQuickConnect = Promise.withResolvers();
  let playbackCount = 0;
  let playbackDevice;
  const stopped = [];
  const firstStopStarted = Promise.withResolvers();
  const failFirstStop = Promise.withResolvers();
  const playId = sequence => String(sequence).padStart(32, '0');
  const slowSegmentStarted = Promise.withResolvers();
  const slowSegmentClosed = Promise.withResolvers();
  const latestRequested = Promise.withResolvers();
  const posterRequested = Promise.withResolvers();
  const posterClosed = Promise.withResolvers();
  const searchRequested = Promise.withResolvers();
  const searchClosed = Promise.withResolvers();
  let holdPoster = false;
  const libraryId = 'a'.repeat(32);
  const movieId = 'b'.repeat(32);
  const transcodeId = 'c'.repeat(32);
  const saverId = 'd'.repeat(32);
  const smallId = 'e'.repeat(32);
  const largeId = 'f'.repeat(32);
  const highBitrateId = '1'.repeat(32);
  const manyId = '2'.repeat(32), excessiveId = '3'.repeat(32);
  const slowLookup = '4'.repeat(32);
  let waiting = 0;
  const bothPending = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const limitedSources = new Map([
    [saverId, { width: 1280, height: 720, bitrate: 3_000_000, saver: true }],
    [smallId, { width: 854, height: 480, bitrate: 950_000, saver: true }],
    [largeId, { width: 3840, height: 2160, bitrate: 3_000_000, saver: false }],
    [highBitrateId, { width: 1280, height: 720, bitrate: 7_000_000, saver: false }],
  ]);
  const upstream=http.createServer(async (req,res)=>{
    res.setHeader('content-type','application/json');
    if (req.url.startsWith('/Videos/ActiveEncodings?')) {
      assert.equal(req.method, 'DELETE');
      assert.match(req.headers.authorization, /test-secret/);
      stopped.push(Object.fromEntries(new URL(req.url, 'http://localhost').searchParams));
      if (stopped.length === 1) {
        firstStopStarted.resolve();
        await failFirstStop.promise;
        res.writeHead(503);
        return res.end();
      }
      res.writeHead(204);
      return res.end();
    }
    if(req.url.startsWith('/Users/AuthenticateByName')) return res.end(JSON.stringify({AccessToken:'test-secret',User:{Id:'user1',Name:'Test'}}));
    if (req.url === '/Users/Me') {
      assert.match(req.headers.authorization, /test-secret/);
      return res.end(JSON.stringify({ Id: 'user1', Name: 'Test' }));
    }
    if (req.url === '/QuickConnect/Initiate') {
      if (holdQuickConnect) {
        quickConnectStarted.resolve();
        await finishQuickConnect.promise;
      }
      return res.end(JSON.stringify({ Code: '123456', Secret: 'upstream-secret' }));
    }
    if(req.url === '/QuickConnect/Connect?secret=upstream-secret') return res.end(JSON.stringify({ Authenticated: approved }));
    if(req.url === '/Users/AuthenticateWithQuickConnect') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { Secret: 'upstream-secret' });
        res.end(JSON.stringify({AccessToken:'test-secret',User:{Id:'user1',Name:'Test'}}));
      });
      return;
    }
    const anchor = { Id: movieId, Type: 'Episode', SeriesId: libraryId };
    if (req.url === '/Items/' + movieId + '?userId=user1') return res.end(JSON.stringify(anchor));
    if (req.url.startsWith('/Shows/' + libraryId + '/Episodes?')) {
      const query = new URL(req.url, 'http://localhost').searchParams;
      assert.equal(query.get('startItemId'), movieId);
      assert.equal(query.get('userId'), 'user1');
      return res.end(JSON.stringify({ Items: [anchor,
        { ...anchor, Id: smallId, Name: 'Second', Path: 'private' }] }));
    }
    if (req.url === '/UserViews?userId=user1') {
      await latestRequested.promise;
      return res.end(JSON.stringify({Items:[
        {Id:libraryId,Name:'Movies',Type:'CollectionFolder',CollectionType:'movies'},
        {Id:'ab'.repeat(16),Name:'Shows',Type:'CollectionFolder',CollectionType:'tvshows'},
        {Id:'ac'.repeat(16),Name:'Collections',Type:'CollectionFolder',CollectionType:'boxsets'},
      ]}));
    }
    if (req.url.startsWith('/Items/Latest?')) {
      latestRequested.resolve();
      return res.end('[]');
    }
    if (req.url.startsWith('/UserItems/Resume?')) {
      const params = new URL(req.url, 'http://localhost').searchParams;
      assert.equal(params.get('userId'), 'user1');
      assert.equal(params.get('mediaTypes'), 'Video');
      assert.equal(params.get('enableUserData'), 'true');
      const resume = { Id: largeId, Name: 'In progress', Type: 'Movie', RunTimeTicks: 120_000_000,
        UserData: { PlaybackPositionTicks: 52_000_000, Key: 'private' }, Path: 'private' };
      return res.end(JSON.stringify({ Items: [resume, { ...resume, Id: saverId, RunTimeTicks: 42 },
        { ...resume, Id: smallId, UserData: null }, { ...resume, Id: movieId, Type: 'Series' }] }));
    }
    if (req.url.startsWith('/Items?') && req.url.includes('SearchTerm=')) {
      const params = new URL(req.url, 'http://localhost').searchParams;
      assert.equal(params.get('userId'), 'user1');
      if (params.get('SearchTerm') === 'episode') {
        assert.equal(params.get('IncludeItemTypes'), 'Movie,Series,Episode');
        assert.equal(params.get('Limit'), '30');
        const first = params.get('StartIndex') === '0';
        return res.end(JSON.stringify({ TotalRecordCount: 2, Items: [{
          Id: first ? movieId : smallId, Name: 'Pilot', Type: 'Episode', SeriesName: 'Fixture',
          IndexNumber: 1, ParentIndexNumber: 2, ImageTags: { Primary: 'tag' },
          Path: 'private', MediaSources: [{ Path: 'private' }],
        }] }));
      }
      assert.equal(params.get('SearchTerm'), 'fixture title');
      res.once('close', searchClosed.resolve);
      searchRequested.resolve();
      return;
    }
    if(req.url.startsWith('/Items?')) {
      const query = new URL(req.url,'http://localhost').searchParams;
      for (const [id, type, limit] of [['ab'.repeat(16), 'Series', '12'], ['ac'.repeat(16), 'BoxSet', '48']]) {
        if (query.get('parentId') === id) {
          assert.equal(query.get('includeItemTypes'), type);
          assert.equal(query.get('limit'), limit);
          return res.end(JSON.stringify({ Items: [], TotalRecordCount: 0 }));
        }
      }
      assert.equal(query.get('parentId'),libraryId);
      assert.equal(query.get('userId'),'user1');
      if (Number(query.get('startIndex')) >= 12) {
        return res.end(JSON.stringify({ TotalRecordCount: 600, Items: Array.from({ length: 12 }, (_, index) => ({
          Id: String(Number(query.get('startIndex')) + index).padStart(32, '0'), Name: 'Movie', Type: 'Movie',
        })) }));
      }
      const firstPage = query.get('startIndex') === '0';
      return res.end(JSON.stringify({Items:[{Id:movieId,Name:'Test Movie',Type:'Movie',ImageTags:{Primary:'tag'}}],TotalRecordCount:firstPage ? 2 : 1}));
    }
    if(req.url.startsWith('/Items/'+movieId+'/Images/Primary?')) {
      assert.match(req.headers.authorization,/test-secret/);
      assert.deepEqual(Object.fromEntries(new URL(req.url, 'http://localhost').searchParams),
        { maxWidth: '320', maxHeight: '480', tag: 'tag' });
      if (holdPoster) {
        res.once('close', posterClosed.resolve);
        posterRequested.resolve();
        return;
      }
      res.setHeader('content-type','image/jpeg');
      return res.end('fixture');
    }
    const sourceId = req.url.split('/')[2];
    if (sourceId === slowLookup) {
      if (++waiting === 2) bothPending.resolve();
      await unblock.promise;
      return res.end(JSON.stringify({ MediaSources: [] }));
    }
    if (sourceId === manyId || sourceId === excessiveId) {
      const sources = Array(1012).fill({ Path: 'private'.repeat(sourceId === manyId ? 760 : 2000) });
      sources.push({ Id: 'usable', SupportsDirectPlay: true });
      return res.end(JSON.stringify({ MediaSources: sources }));
    }
    const sourceFixture = limitedSources.get(sourceId);
    if (sourceFixture && req.url.endsWith('/PlaybackInfo?UserId=user1')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks));
      const { width, height, bitrate, saver } = sourceFixture;
      assert.equal(request.MaxStreamingBitrate, saver ? 2_100_000 : 4_000_000);
      assert.equal(request.AllowVideoStreamCopy, saver ? false : undefined);
      assert.ok(request.DeviceProfile.CodecProfiles[0].Conditions.some(condition => condition.Property === 'Height' && condition.Value === (saver ? '480' : '720')));
      return res.end(JSON.stringify({PlaySessionId:playId(20),MediaSources:[{
        Id: sourceId, SupportsDirectPlay: true, SupportsTranscoding: true,
        MediaStreams: [{ Type:'Video', Width:width, Height:height }], Bitrate: bitrate,
        TranscodingUrl:'/videos/'+sourceId+'/master.m3u8?videoBitrate=8000000&audioBitrate=256000&allowVideoStreamCopy=true',
      }]}));
    }
    if (sourceFixture && req.url.startsWith('/videos/') && req.url.includes('/master.m3u8?')) {
      const query = new URL(req.url,'http://localhost').searchParams;
      assert.equal(query.get('MaxHeight'), sourceFixture.saver ? '480' : '720');
      assert.equal(query.get('MaxWidth'), sourceFixture.saver ? '854' : '1280');
      assert.equal(query.get('VideoBitRate'), sourceFixture.saver ? '1908000' : '3808000');
      assert.equal(query.get('AudioBitRate'), '192000');
      assert.equal(query.get('AllowVideoStreamCopy'), 'false');
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nmain.m3u8\n');
    }
    if(req.url.startsWith('/Items/'+transcodeId+'/PlaybackInfo?')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const profile = JSON.parse(Buffer.concat(chunks));
      if (profile.DeviceProfile.TranscodingProfiles[0].AudioCodec === 'opus') {
        assert.equal(profile.EnableDirectPlay,false);
        assert.equal(profile.AllowAudioStreamCopy,false);
      }
      playbackDevice = req.headers.authorization.match(/DeviceId="([^"]+)"/)[1];
      return res.end(JSON.stringify({PlaySessionId:playId(++playbackCount),MediaSources:[{
        SupportsDirectPlay:false,SupportsTranscoding:true,RunTimeTicks:120000000,
        TranscodingUrl:'/Videos/'+transcodeId+'/master.m3u8?api_key=test-secret',
      },{
        SupportsDirectPlay:false,SupportsTranscoding:true,RunTimeTicks:120000000,
        TranscodingUrl:'/Videos/'+transcodeId+'/master.m3u8?source=alternate',
      }]}));
    }
    if(req.url.startsWith('/Videos/'+transcodeId+'/')) {
      const target = new URL(req.url,'http://localhost');
      assert.match(req.headers.authorization,/test-secret/);
      assert.equal(target.searchParams.has('api_key'),false);
      assert.equal(target.searchParams.get('DeviceId'), playbackDevice);
      assert.equal(target.searchParams.get('PlaySessionId'), playId(1));
      if (target.pathname.endsWith('/master.m3u8')) {
        assert.equal(target.searchParams.get('MaxHeight'),'720');
        return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2800000\nmain.m3u8\n');
      }
      if (target.pathname.endsWith('/main.m3u8')) {
        return res.end('#EXTM3U\n#EXT-X-MAP:URI="hls1/main/-1.mp4"\n#EXTINF:4,\nhls1/main/0.mp4\n#EXTINF:4,\nhls1/main/1.mp4\n#EXT-X-ENDLIST\n');
      }
      if (target.pathname.endsWith('/1.mp4')) {
        res.once('close', slowSegmentClosed.resolve);
        slowSegmentStarted.resolve();
        return;
      }
      return res.end('segment');
    }
    if(req.url.startsWith('/Items/')) return res.end(JSON.stringify({MediaSources:[{Id:'source',Name:'Test',Container:'mp4',SupportsDirectPlay:true}]}));
    if(req.url.startsWith('/Videos/')) { seenRange=req.headers.range; seenAuth=req.headers.authorization; seenMediaQuery=new URL(req.url,'http://localhost').searchParams; res.writeHead(206,{'content-type':'video/mp4','content-range':'bytes 0-2/3'}); return res.end('abc'); }
    if(req.url.startsWith('/api/skipSegments')) return res.end(JSON.stringify([{actionType:'skip',segment:[1,2]},{actionType:'mute',segment:[3,4]}]));
    res.writeHead(404); res.end('{}');
  });
  upstream.listen(0,'127.0.0.1'); await once(upstream,'listening'); t.after(()=>upstream.close());
  const portServer=http.createServer(); portServer.listen(0,'127.0.0.1'); await once(portServer,'listening'); const port=portServer.address().port; await new Promise(r=>portServer.close(r));
  const child=spawn(process.execPath,['server.mjs','--api-only'],{env:{...process.env,PORT:String(port),JELLYFIN_URL:`http://127.0.0.1:${upstream.address().port}`,SPONSORBLOCK_BASE:`http://127.0.0.1:${upstream.address().port}`},stdio:['ignore','pipe','pipe']}); t.after(()=>child.kill()); await once(child.stdout,'data');
  const base=`http://127.0.0.1:${port}`;
  assert.equal((await fetch(base+'/api/jellyfin/me')).status,401);
  assert.equal((await fetch(base+'/api/jellyfin/me',{headers:{cookie:'other=%broken'}})).status,401);
  assert.equal((await fetch(base+'/api/jellyfin/login',{
    method:'POST',headers:{origin:'https://example.invalid','content-type':'application/json'},
    body:JSON.stringify({username:'x',password:'y'}),
  })).status,403);
  const login=await fetch(base+'/api/jellyfin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'x',password:'y'})}); assert.equal(login.status,200); const cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base+'/api/jellyfin/me',{headers:{cookie:`other=%broken; ${cookie}`}})).status,200);
  assert.equal((await fetch(base+'/api/jellyfin/logout',{method:'POST',headers:{cookie,'sec-fetch-site':'cross-site'}})).status,403);
  const catalogue = base+'/api/jellyfin/catalogue';
  const poster = base+'/api/jellyfin/poster/'+movieId;
  const folder = catalogue+'?parent='+libraryId;
  assert.equal((await fetch(catalogue)).status,401);
  assert.equal((await fetch(folder,{headers:{cookie}})).status,404);
  const home = await (await fetch(catalogue,{headers:{cookie}})).json();
  assert.equal(home.libraries[0].folder,true);
  assert.equal(home.libraries[0].name,'Movies');
  for (const id of ['ab'.repeat(16), 'ac'.repeat(16)]) {
    assert.equal((await fetch(catalogue+'?parent='+id, { headers: { cookie } })).status, 200);
  }
  assert.deepEqual(home.continuing, [{ id: largeId, name: 'In progress', type: 'Movie',
    folder: false, image: false, resumeAt: 5.2, duration: 12 }]);
  const shelf = name => fetch(catalogue + '?shelf=' + name, { headers: { cookie } });
  const libraries = await (await shelf('libraries')).json();
  assert.deepEqual(libraries.libraries, home.libraries);
  assert.deepEqual(libraries.continuing, []);
  assert.deepEqual((await (await shelf('resume')).json()).continuing, home.continuing);
  assert.equal((await shelf('unknown')).status, 400);
  const nextUrl = catalogue + '?nextEpisode=' + movieId;
  assert.equal((await fetch(nextUrl)).status, 401);
  const { next } = await (await fetch(nextUrl, { headers: { cookie } })).json();
  assert.equal(next.id, smallId);
  assert.equal(next.name, 'Second');
  assert.ok(!JSON.stringify(next).includes('private'));
  const children = await (await fetch(folder,{headers:{cookie}})).json();
  assert.equal(children.next,1);
  assert.equal(children.items[0].name,'Test Movie');
  assert.equal((await (await fetch(folder+'&start=1',{headers:{cookie}})).json()).next,null);
  assert.equal((await fetch(poster)).status,401);
  const artwork = await fetch(poster, { headers: { cookie } });
  assert.equal(artwork.headers.get('content-type'), 'image/jpeg');
  assert.equal(artwork.headers.get('cache-control'), 'private, no-store');
  assert.equal(await artwork.text(), 'fixture');
  holdPoster = true;
  const posterAbort = new AbortController();
  const canceledPoster = assert.rejects(fetch(poster, { headers: { cookie }, signal: posterAbort.signal }), { name: 'AbortError' });
  await posterRequested.promise;
  posterAbort.abort();
  await canceledPoster;
  await posterClosed.promise;
  holdPoster = false;
  const search = base + '/api/jellyfin/search?q=episode';
  assert.equal((await fetch(search)).status, 401);
  assert.equal((await fetch(search + '&start=-1', { headers: { cookie } })).status, 400);
  assert.equal((await fetch(search + 'x'.repeat(180), { headers: { cookie } })).status, 400);
  const first = await (await fetch(search, { headers: { cookie } })).json();
  assert.deepEqual(first, { next: 1, items: [{
    Id: movieId, Name: 'Pilot', Type: 'Episode', SeriesName: 'Fixture', ParentIndexNumber: 2, IndexNumber: 1, image: true,
  }] });
  const last = await (await fetch(search + '&start=1', { headers: { cookie } })).json();
  assert.equal(last.next, null);
  assert.equal(last.items[0].Id, smallId);
  for (let start = 12; start <= 540; start += 12) {
    const page = await fetch(folder + '&start=' + start, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.equal((await page.json()).next, start + 12);
  }
  const searchAbort = new AbortController();
  const canceledSearch = assert.rejects(fetch(base + '/api/jellyfin/search?q=fixture+title', {
    headers: { cookie }, signal: searchAbort.signal,
  }), { name: 'AbortError' });
  await searchRequested.promise;
  searchAbort.abort();
  await canceledSearch;
  await searchClosed.promise;
  const lookup = (id, method = 'GET') => fetch(base + '/api/jellyfin/playback/' + id, { method, headers: { cookie } });
  assert.equal((await lookup(manyId, 'HEAD')).status, 405);
  const blocked = [lookup(slowLookup), lookup(slowLookup)];
  try {
    await bothPending.promise;
    const busy = await lookup(manyId);
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get('retry-after'), '3');
  } finally {
    unblock.resolve();
    await Promise.all(blocked);
  }
  const excessive = await lookup(excessiveId);
  assert.equal(excessive.status, 502);
  assert.match((await excessive.json()).error, /too much source data/);
  const many = await (await lookup(manyId)).json();
  assert.equal(many.sourceIndex, 1012);
  const reopened = await (await lookup(manyId + '?source=' + many.sourceIndex)).json();
  assert.equal(reopened.sourceIndex, many.sourceIndex);
  assert.doesNotMatch(JSON.stringify(many), /private/);
  const info=await (await fetch(base+'/api/jellyfin/playback/abcdef12',{headers:{cookie}})).json(); assert.ok(!info.streamUrl.includes('test-secret'));
  const stream=await fetch(base+info.streamUrl+'&static=false&mediaSourceId=override',{headers:{cookie,range:'bytes=0-2'}}); assert.equal(stream.status,206); assert.equal(await stream.text(),'abc'); assert.equal(seenRange,'bytes=0-2'); assert.match(seenAuth,/test-secret/);
  assert.equal(seenMediaQuery.get('static'),'true');
  assert.equal(seenMediaQuery.get('mediaSourceId'),'source');
  assert.equal((await fetch(base+info.streamUrl)).status,401);
  const other=await fetch(base+'/api/jellyfin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'y',password:'z'})});
  const otherCookie = other.headers.get('set-cookie').split(';')[0];
  const saver = await (await fetch(base+'/api/jellyfin/playback/'+saverId+'?quality=480',{headers:{cookie}})).json();
  assert.equal(saver.serverTranscoding,true);
  assert.match(await (await fetch(base+saver.streamUrl,{headers:{cookie}})).text(), /#EXTM3U/);
  const small = await (await fetch(base+'/api/jellyfin/playback/'+smallId+'?quality=480',{headers:{cookie}})).json();
  assert.equal(small.serverTranscoding,false);
  for (const id of [largeId, highBitrateId]) {
    const oversized = await (await fetch(base+'/api/jellyfin/playback/'+id,{headers:{cookie}})).json();
    assert.equal(oversized.serverTranscoding, true);
    assert.match(await (await fetch(base+oversized.streamUrl,{headers:{cookie}})).text(), /#EXTM3U/);
  }
  assert.equal((await fetch(base+'/api/jellyfin/playback/'+smallId+'?quality=999',{headers:{cookie}})).status,400);
  assert.equal((await fetch(poster,{headers:{cookie:other.headers.get('set-cookie').split(';')[0]}})).status,404);
  assert.equal((await fetch(base+info.streamUrl,{headers:{cookie:other.headers.get('set-cookie').split(';')[0]}})).status,404);
  const converted = await (await fetch(base+'/api/jellyfin/playback/'+transcodeId,{headers:{cookie}})).json();
  assert.equal(converted.serverTranscoding,true);
  assert.equal(converted.duration,12);
  assert.equal(converted.sourceIndex,0);
  assert.equal(converted.nextSource,1);
  const alternate = await (await fetch(base+'/api/jellyfin/playback/'+transcodeId+'?source=1',{headers:{cookie}})).json();
  assert.equal(alternate.sourceIndex,1);
  assert.equal(alternate.nextSource,null);
  assert.equal((await fetch(base+converted.streamUrl)).status,401);
  assert.equal((await fetch(base+converted.streamUrl,{headers:{cookie:other.headers.get('set-cookie').split(';')[0]}})).status,404);
  const master = await (await fetch(base+converted.streamUrl,{headers:{cookie}})).text();
  assert.doesNotMatch(master,/test-secret|\/Videos\//);
  const variant = master.trim().split('\n').at(-1);
  const playlist = await (await fetch(base+variant,{headers:{cookie}})).text();
  const map = playlist.match(/URI="([^"]+)"/)[1];
  const [segment, slowSegment] = playlist.trim().split('\n').filter(line => !line.startsWith('#'));
  assert.match(map,/^\/jf\/hls\//);
  assert.match(segment,/^\/jf\/hls\//);
  assert.equal(await (await fetch(base+segment,{headers:{cookie}})).text(),'segment');
  const release = (grant, headers = {}, signal) => fetch(base+'/api/jellyfin/release', {
    method:'POST', headers:{'content-type':'application/json', ...headers}, body:JSON.stringify({grant}), signal,
  });
  assert.notEqual(converted.grant, playId(1));
  assert.equal((await release(converted.grant)).status,401);
  assert.equal((await release(converted.grant,{cookie,origin:'https://example.invalid'})).status,403);
  assert.equal((await release(converted.grant,{cookie:otherCookie})).status,200);
  assert.equal((await release(alternate.grant,{cookie})).status,200);
  assert.deepEqual(stopped,[]);
  const inFlight = fetch(base+slowSegment,{headers:{cookie},signal:AbortSignal.timeout(5000)});
  await slowSegmentStarted.promise;
  const firstRelease = release(converted.grant, {cookie});
  try {
    await firstStopStarted.promise;
    assert.equal((await inFlight).status, 410);
    await slowSegmentClosed.promise;
    assert.equal((await fetch(base+segment, {headers:{cookie}})).status, 404);
    await assert.rejects(release(converted.grant, {cookie}, AbortSignal.timeout(200)), { name: 'TimeoutError' });
    assert.equal(stopped.length, 1);
  } finally {
    failFirstStop.resolve();
    const response = await firstRelease;
    assert.equal(response.status, 502);
    await response.body.cancel();
  }
  assert.equal((await release(converted.grant,{cookie})).status,200);
  const encoding = {deviceId:playbackDevice,playSessionId:playId(1)};
  assert.deepEqual(stopped,[encoding, encoding]);
  assert.equal((await fetch(base+segment,{headers:{cookie} })).status,404);
  assert.equal((await release(converted.grant,{cookie})).status,200);
  assert.equal((await release(info.grant,{cookie})).status,200);
  assert.equal((await fetch(base+info.streamUrl,{headers:{cookie} })).status,404);
  assert.equal(stopped.length,2);
  const opus = await (await fetch(base+'/api/jellyfin/playback/'+transcodeId+'?conversion=opus',{headers:{cookie}})).json();
  assert.equal(opus.serverTranscoding,true);
  assert.equal((await fetch(base+'/jf/Users',{headers:{cookie}})).status,403);
  const sponsors=await (await fetch(base+'/api/youtube/sponsors/abcdefghijk')).json(); assert.equal(sponsors.segments.length,1);
  await fetch(base+'/api/jellyfin/logout',{method:'POST',headers:{cookie}}); assert.equal((await fetch(base+'/api/jellyfin/me',{headers:{cookie}})).status,401);
  const quick = (action, body) => fetch(base + '/api/jellyfin/quick-connect/' + action, {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body), signal:AbortSignal.timeout(5000),
  });
  const challenge = await (await quick('start', {})).json();
  assert.equal(challenge.code,'123456');
  assert.equal(challenge.Secret,undefined);
  assert.notEqual(challenge.handle,'upstream-secret');
  assert.deepEqual(await (await quick('poll',{handle:challenge.handle})).json(),{state:'pending'});
  approved = true;
  const loggedIn = await quick('poll',{handle:challenge.handle});
  const quickCookie = loggedIn.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base+'/api/jellyfin/me',{headers:{cookie:quickCookie}})).status,200);
  assert.equal((await quick('poll',{handle:challenge.handle})).status,410);
  await Promise.all(Array.from({ length: 63 }, async () => {
    const response = await quick('start', {});
    assert.equal(response.status, 200);
    await response.body.cancel();
  }));
  holdQuickConnect = true;
  const lastChallenge = quick('start', {});
  try {
    await quickConnectStarted.promise;
    assert.equal((await quick('start', {})).status, 429);
  } finally {
    finishQuickConnect.resolve();
  }
  assert.equal((await lastChallenge).status, 200);
});
