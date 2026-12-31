import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';

async function freePort(){const s=http.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p;}
test('tailnet gateway requires the expected identity and same-origin controls',async t=>{
 let received;
 const app=http.createServer(async(req,res)=>{let body='';for await(const c of req)body+=c;received={path:req.url,host:req.headers.host,origin:req.headers.origin,cookie:req.headers.cookie,range:req.headers.range,body}; res.setHeader('server-timing', req.url.includes('malformed') ? 'internal;desc="private"' : 'jellyfin;dur=231');res.setHeader('content-type','application/json');if(req.url==='/api/jellyfin/login')res.setHeader('set-cookie','media_session=fixture; HttpOnly; Secure');res.end('{"ok":true}');});
 app.listen(0,'127.0.0.1');await once(app,'listening');t.after(()=>app.close());
 const port=await freePort(), host='example.tailnet.ts.net:8443', user='viewer@example.invalid';
 const child=spawn(process.execPath,['tools/tailnet_gateway.mjs'],{env:{...process.env,OPENPLAY_TAILNET_HOST:host,OPENPLAY_TAILNET_LOGIN_SHA256:createHash('sha256').update(user).digest('hex'),OPENPLAY_TAILNET_GATEWAY_PORT:String(port),OPENPLAY_APP_PORT:String(app.address().port)},stdio:['ignore','pipe','pipe']});t.after(()=>child.kill());await once(child.stdout,'data');
 let setCookie, timing;
 async function send(path,{identity=user,origin,method='GET',targetHost=host,body,cookie,range}={}){return await new Promise((resolve,reject)=>{const headers={host:targetHost};if(identity!==null)headers['tailscale-user-login']=identity;if(origin)headers.origin=origin;if(body)headers['content-type']='application/json';if(cookie)headers.cookie=cookie;if(range)headers.range=range;const req=http.request({host:'127.0.0.1',port,path,method,headers},res=>{setCookie=res.headers['set-cookie'];timing=res.headers['server-timing'];res.resume();res.on('end',()=>resolve(res.statusCode))});req.on('error',reject);req.end(body);});}
 assert.equal(await send('/',{identity:null}),403);
 assert.equal(await send('/',{identity:'other@example.invalid'}),403);
 assert.equal(await send('/',{targetHost:'attacker.invalid'}),403);
 assert.equal(await send('/api/jellyfin/me',{identity:null}),403);
 assert.equal(await send('/api/jellyfin/me'),200);
 assert.equal(timing, undefined);
 const segment = '/jf/hls/' + 'a'.repeat(32) + '/' + 'b'.repeat(24) + '.m4s';
 assert.equal(await send(segment), 200);
 assert.equal(timing, 'jellyfin;dur=231');
 assert.equal(await send(segment + '?malformed'), 200);
 assert.equal(timing, undefined);
 const selection = '/api/jellyfin/playback/abcdef12?version=' + 'v'.repeat(24) + '&lighter=1&language=rus';
 assert.equal(await send(selection), 200);
 assert.equal(received.path, selection);
 assert.equal(await send('/api/jellyfin/Users'),404);
 for (const path of ['/api/jellyfin/progress','/api/jellyfin/subtitles']) {
   assert.equal(await send(path),404);
   assert.equal(await send(path,{method:'POST',origin:'https://attacker.invalid',body:'{}'}),403);
   assert.equal(await send(path,{method:'POST',origin:'https://'+host,body:'{}'}),200);
 }
 assert.equal(await send('/api/jellyfin/release',{method:'POST',origin:'https://attacker.invalid',body:'{}'}),403);
 assert.equal(await send('/api/jellyfin/release',{method:'POST',origin:`https://${host}`,body:'{}'}),200);
 assert.equal(await send('/api/jellyfin/login'),404);
 assert.equal(await send('/api/jellyfin/login',{method:'POST',origin:'https://attacker.invalid',body:'{}'}),403);
 assert.equal(await send('/api/jellyfin/login',{method:'POST',origin:`https://${host}`,body:'{}'}),200);
 assert.deepEqual(setCookie,['media_session=fixture; HttpOnly; Secure']);
 assert.equal(await send('/jf/Videos/abcdef12/stream?play=fixture',{cookie:'media_session=fixture',range:'bytes=0-2'}),200);
 assert.equal(received.cookie,'media_session=fixture');
 assert.equal(received.range,'bytes=0-2');
 assert.equal(await send('/api/youtube/search?q=x',{cookie:'media_session=fixture'}),200);
 assert.equal(received.cookie,undefined);
 assert.equal(await send('/capture/start',{method:'POST',origin:'https://attacker.invalid',body:'{}'}),403);
 assert.equal(await send('/capture/start',{method:'POST',origin:`https://${host}`,body:'{}'}),200);
 assert.equal(received.host,`127.0.0.1:${app.address().port}`);
 assert.equal(received.origin,`http://127.0.0.1:${app.address().port}`);
 assert.equal(received.body,'{}');
 assert.equal(await send('/capture/index.m3u8'),200);
});
