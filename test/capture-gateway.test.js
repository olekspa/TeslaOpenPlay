import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function port() {
  const server=http.createServer(); server.listen(0,'127.0.0.1'); await once(server,'listening');
  const n=server.address().port; await new Promise(resolve=>server.close(resolve)); return n;
}

test('local capture gateway enforces routes, origin and loopback host', async t => {
  let received;
  const upstream=http.createServer(async (req,res)=>{
    let body=''; for await (const chunk of req) body+=chunk;
    received={url:req.url,origin:req.headers.origin,body};
    res.writeHead(200,{'content-type':'application/json'}); res.end('{"ok":true}');
  });
  upstream.listen(0,'127.0.0.1'); await once(upstream,'listening'); t.after(()=>upstream.close());
  const appPort=await port();
  const child=spawn(process.execPath,['server.mjs'],{env:{...process.env,HOST:'127.0.0.1',PORT:String(appPort),OPENPLAY_LOCAL_CAPTURE:'1',OPENPLAY_CAPTURE_PORT:String(upstream.address().port)},stdio:['ignore','pipe','pipe']});
  t.after(()=>child.kill()); await once(child.stdout,'data');
  const base=`http://127.0.0.1:${appPort}`;
  assert.equal((await (await fetch(base+'/api/capabilities')).json()).localCapture,true);
  assert.equal((await fetch(base+'/capture/status')).status,200);
  assert.equal((await fetch(base+'/capture/status',{headers:{'sec-fetch-site':'cross-site'}})).status,403);
  assert.equal(received.url,'/capture/status');
  assert.equal((await fetch(base+'/capture/../../api/health')).status,200); // URL normalization cannot reach the capture adapter.
  assert.equal(received.url,'/capture/status');
  assert.equal((await fetch(base+'/capture/unknown')).status,404);
  assert.equal((await fetch(base+'/capture/start',{method:'POST',headers:{origin:'https://attacker.invalid','content-type':'application/json'},body:'{}'})).status,403);
  assert.equal((await fetch(base+'/capture/start',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:'{}'})).status,200);
  assert.equal(received.origin,'http://127.0.0.1:5173');
  assert.equal(received.body,'{}');
  const spoof=await new Promise((resolve,reject)=>{const r=http.request({host:'127.0.0.1',port:appPort,path:'/capture/status',headers:{host:'attacker.invalid'}},res=>{res.resume();resolve(res.statusCode)});r.on('error',reject);r.end()});
  assert.equal(spoof,403);
});

test('local capture refuses non-loopback server binding', async () => {
  const child=spawn(process.execPath,['server.mjs'],{env:{...process.env,HOST:'0.0.0.0',OPENPLAY_LOCAL_CAPTURE:'1'},stdio:'ignore'});
  const [code]=await once(child,'exit'); assert.notEqual(code,0);
});
