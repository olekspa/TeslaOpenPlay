import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function freePort(){const s=http.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p;}
test('public route guard restricts hosts, routes and cross-origin controls',async t=>{
 let received;
 const app=http.createServer(async(req,res)=>{let body='';for await(const c of req)body+=c;received={path:req.url,host:req.headers.host,origin:req.headers.origin,authorization:req.headers.authorization,cookie:req.headers.cookie,identity:req.headers['tailscale-user-login'],range:req.headers.range,body}; res.setHeader('server-timing', req.url.includes('malformed') ? 'internal;desc="private"' : 'jellyfin;dur=231');res.setHeader('content-type','application/json');if(req.url==='/api/jellyfin/login')res.setHeader('set-cookie','media_session=fixture; Secure; HttpOnly');res.end('{"ok":true}');});
 app.listen(0,'127.0.0.1');await once(app,'listening');t.after(()=>app.close());
 const port=await freePort(), host='example.tailnet.ts.net:10000';
 const child=spawn(process.execPath,['tools/public_gateway.mjs'],{env:{...process.env,OPENPLAY_PUBLIC_AUTH_MODE:"upstream",OPENPLAY_PUBLIC_HOST:host,OPENPLAY_PUBLIC_GATEWAY_PORT:String(port),OPENPLAY_APP_PORT:String(app.address().port)},stdio:['ignore','pipe','pipe']});t.after(()=>child.kill());await once(child.stdout,'data');
 let setCookie, timing;
 async function send(path,{origin,method='GET',targetHost=host,body,extraHeaders={}}={}){return await new Promise((resolve,reject)=>{const headers={host:targetHost,...extraHeaders};if(origin)headers.origin=origin;if(body && !headers['content-type'])headers['content-type']='application/json';const req=http.request({host:'127.0.0.1',port,path,method,headers},res=>{setCookie=res.headers['set-cookie'];timing=res.headers['server-timing'];res.resume();res.on('end',()=>resolve(res.statusCode))});req.on('error',reject);req.end(body);});}
 assert.equal(await send('/',{targetHost:'attacker.invalid'}),403);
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
 assert.equal(await send('/api/jellyfin/login',{method:'POST',origin:'https://attacker.invalid',body:'{}'}),403);
 assert.equal(await send('/api/jellyfin/login',{method:'POST',origin:`https://${host}`,body:'{}'}),200);
 assert.deepEqual(setCookie,['media_session=fixture; Secure; HttpOnly']);
 const cookie='media_session='+'a'.repeat(43);
 assert.equal(await send('/jf/Videos/abcdef12/stream?play=fixture',{extraHeaders:{cookie:'other=discard; '+cookie,range:'bytes=0-2',authorization:'Basic fixture'}}),200);
 assert.equal(received.cookie,cookie);
 assert.equal(received.range,'bytes=0-2');
 assert.equal(received.authorization,undefined);
 assert.equal(await send('/capture/start'),404);
 assert.equal(await send('/capture/status',{method:'POST',origin:`https://${host}`,body:'{}'}),403);
 assert.equal(await send('/capture/start',{method:'POST',body:'{}'}),403);
 assert.equal(await send('/capture/start',{method:'POST',origin:`https://${host}`,body:'{}',extraHeaders:{'content-type':'text/plain'}}),403);
 assert.equal(await send('/capture/start',{method:'POST',origin:'https://attacker.invalid',body:'{}'}),403);
 assert.equal(await send('/capture/start',{method:'POST',origin:`https://${host}`,body:'{}'}),200);
 assert.equal(received.host,`127.0.0.1:${app.address().port}`);
 assert.equal(received.origin,`http://127.0.0.1:${app.address().port}`);
 assert.equal(received.body,'{}');
 assert.equal(await send('/capture/index.m3u8',{extraHeaders:{authorization:'Basic not-a-real-credential',cookie:'test=1','tailscale-user-login':'spoofed'}}),200);
 assert.equal(received.authorization,undefined);
 assert.equal(received.cookie,undefined);
 assert.equal(received.identity,undefined);
 assert.equal(await send('/capture/seg00001.m4s'),200);
 assert.equal(await send('/capture/../../api/jellyfin/Users'),404);
});
