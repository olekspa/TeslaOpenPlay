// Exercise the actual public-route policy without a public listener, DNS
// changes, remote accounts, or trusting a certificate outside this profile.
import { createServer } from 'node:https';
import { request } from 'node:http';
import { join } from 'node:path';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';

export async function publicReserveFixture(url, directory) {
  const upstream = new URL(url);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1') throw new Error('Use a loopback fixture');
  const dns = 'openplay-fixture.ts.net';
  const key = join(directory, 'test.key'), cert = join(directory, 'test.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + dns, '-addext', 'subjectAltName=DNS:' + dns, '-keyout', key, '-out', cert],
  { stdio: 'ignore', timeout: 10000 });
  const spki = new X509Certificate(readFileSync(cert)).publicKey.export({ type: 'spki', format: 'der' });
  const pin = createHash('sha256').update(spki).digest('base64');
  const local = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.method !== 'GET' || !/^\/(?:assets\/[\w.-]+|api\/capabilities)?$/.test(req.url)) {
      return res.writeHead(404).end();
    }
    const pass = request({ host: '127.0.0.1', port: upstream.port, path: req.url,
      headers: req.headers.range ? { range: req.headers.range } : {} }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    pass.on('error', () => res.destroy());
    res.on('close', () => pass.destroy());
    pass.end();
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  local.unref();
  return {
    url: 'https://' + dns + ':10000/',
    args: ['--no-proxy-server', '--host-resolver-rules=MAP ' + dns + ' 127.0.0.1:' + local.address().port,
      '--ignore-certificate-errors-spki-list=' + pin],
    close() { local.closeAllConnections(); local.close(); },
  };
}
