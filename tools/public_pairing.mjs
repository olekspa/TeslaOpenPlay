import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cookie = '__Host-openplay';
const formCookie = '__Host-openplay-pair';
const formCookieAttributes = 'Path=/; Secure; HttpOnly; SameSite=Strict';
const sessionSeconds = 30 * 24 * 60 * 60;
const maxAttempts = 5;

function same(a, b) {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function createPairing(directory, origin) {
  const keyFile = join(directory, 'session.key');
  if (process.platform !== 'win32' &&
      ((statSync(directory).mode & 0o077) || (statSync(keyFile).mode & 0o077))) {
    throw new Error('OpenPlay pairing files must be private.');
  }
  const key = readFileSync(keyFile);
  if (key.length !== 32) throw new Error('Invalid OpenPlay session key.');
  const pinFile = join(directory, 'pin.json');
  const sign = value => createHmac('sha256', key).update(value).digest('base64url');

  function paired(req) {
    const value = req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${cookie}=([\\w.-]+)(?=;|$)`))?.[1];
    if (!value) return false;
    const match = /^(\d{10})\.([\w-]{24})\.([\w-]{43})$/.exec(value);
    return Boolean(match && Number(match[1]) > Math.floor(Date.now() / 1000) &&
      same(match[3], sign(match[1] + '.' + match[2])));
  }

  function page(res, status = 200, message = '') {
    const challenge = randomBytes(18).toString('base64url');
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      'set-cookie': `${formCookie}=${challenge}; ${formCookieAttributes}; Max-Age=600`,
    });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pair with OpenPlay</title>
<style>html{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121316;color:#f5f0e8;font:18px system-ui}main{width:min(30rem,85vw);padding:2rem;box-sizing:border-box;background:#202126;border:1px solid #515055;border-radius:1rem}h1{margin-top:0;font-size:2rem}label,input,button{display:block;width:100%;box-sizing:border-box}input,button{font:inherit;margin:.65rem 0;padding:.8rem;border-radius:.5rem}input{border:1px solid #87848b;background:#15161a}button{color:#221910;background:#ebbb7c;border:0;font-weight:700;cursor:pointer}[role=alert]{color:#ffc997}</style>
<main><h1>Pair with OpenPlay</h1><form method="post" action="/pair"><input type="hidden" name="challenge" value="${challenge}"><label for="pin">Pairing PIN</label><input id="pin" name="pin" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="5" pattern="[0-9]{5}" required><button>Pair this browser</button></form>${message ? `<p role="alert">${message}</p>` : ''}</main></html>`);
  }

  async function enter(req, res) {
    const requestOrigin = req.headers.origin;
    if ((requestOrigin && requestOrigin !== 'null' && requestOrigin !== origin) ||
        req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
      return page(res, 403, 'Open the pairing page again and submit the form there.');
    }
    let text = '';
    for await (const chunk of req) {
      text += chunk.toString('utf8');
      if (text.length > 128) return page(res, 400, 'Enter the five-digit PIN.');
    }
    const fields = new URLSearchParams(text);
    const challenge = fields.get('challenge') || '';
    const expected = req.headers.cookie?.match(/(?:^|;\s*)__Host-openplay-pair=([\w-]{24})(?=;|$)/)?.[1];
    if (!expected || !/^[\w-]{24}$/.test(challenge) || !same(challenge, expected)) {
      return page(res, 403, 'This pairing form is out of date. Enter your PIN again below.');
    }
    const pin = fields.get('pin') || '';
    if (!/^\d{5}$/.test(pin)) return page(res, 400, 'Enter the five-digit PIN.');
    let pairing;
    try {
      pairing = JSON.parse(readFileSync(pinFile, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return page(res, 410, 'Request a new pairing PIN.');
      throw error;
    }
    if (!Number.isSafeInteger(pairing.expires) || pairing.expires <= Date.now() ||
        !Number.isSafeInteger(pairing.attempts) || pairing.attempts >= maxAttempts) {
      return page(res, 410, 'This PIN expired or ran out of attempts. Request a new PIN.');
    }
    if (pairing.used === true) return page(res, 410, 'This PIN has already been used. Request a new PIN.');
    const matched = typeof pairing.digest === 'string' && /^[\w-]{43}$/.test(pairing.digest) &&
      same(sign('pin:' + pin), pairing.digest);
    const next = matched ? { expires: pairing.expires, used: true, attempts: pairing.attempts }
      : { ...pairing, attempts: pairing.attempts + 1 };
    writeFileSync(pinFile + '.next', JSON.stringify(next), { mode: 0o600 });
    renameSync(pinFile + '.next', pinFile);
    if (!matched) return page(res, 403, 'That PIN did not match.');
    const expires = Math.floor(Date.now() / 1000) + sessionSeconds;
    const value = expires + '.' + randomBytes(18).toString('base64url');
    res.writeHead(303, {
      location: '/', 'cache-control': 'no-store',
      'set-cookie': `${cookie}=${value}.${sign(value)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${sessionSeconds}`,
    });
    res.end();
  }

  return { paired, page, enter };
}
