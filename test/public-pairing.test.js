import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPairing } from '../tools/public_pairing.mjs';

test('a one-time PIN issues an independent session cookie and rejects reuse', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openplay-pair-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const origin = 'https://example.tailnet.ts.net:10000';
  const pin = '19325';
  await writeFile(path.join(directory, 'session.key'), key, { mode: 0o600 });
  await writeFile(path.join(directory, 'pin.json'), JSON.stringify({
    digest: createHmac('sha256', key).update('pin:' + pin).digest('base64url'),
    expires: Date.now() + 60_000, attempts: 0,
  }), { mode: 0o600 });
  const pairing = createPairing(directory, origin);
  const response = () => ({
    writeHead(status, headers) { Object.assign(this, { status, headers }); },
    end(body) { this.body = body; },
  });
  async function enter(input, { requestOrigin = origin, useForm = true } = {}) {
    const form = response();
    pairing.page(form);
    const cookie = form.headers['set-cookie'].split(';')[0];
    const challenge = form.body.match(/name="challenge" value="([\w-]+)"/)[1];
    const req = {
      headers: { origin: requestOrigin, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(new URLSearchParams({ pin: input, challenge: useForm ? challenge : '' }).toString());
      },
    };
    const res = response();
    await pairing.enter(req, res);
    return res;
  }
  assert.equal((await enter(pin, { requestOrigin: 'https://wrong.invalid' })).status, 403);
  assert.equal((await enter(pin, { requestOrigin: 'null', useForm: false })).status, 403);
  assert.equal((await enter('99999')).status, 403);
  const result = await enter(pin, { requestOrigin: 'null' });
  assert.equal(result.status, 303);
  assert.match(result.headers['set-cookie'], /; Secure; HttpOnly; SameSite=Lax/);
  const cookie = result.headers['set-cookie'].split(';')[0];
  assert.equal(pairing.paired({ headers: { cookie } }), true);
  assert.equal(pairing.paired({ headers: { cookie: cookie.replace(/^(__Host-openplay=)\d/, '$10') } }), false);
  assert.equal((await enter(pin)).status, 410);
  assert.equal(createPairing(directory, origin).paired({ headers: { cookie } }), true);
});
