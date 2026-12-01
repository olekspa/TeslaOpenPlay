import test from 'node:test';
import assert from 'node:assert/strict';
import { extractorCommand } from '../extractor-command.mjs';

test('browser extraction is explicit, isolated and validates the container name', () => {
  const normal = extractorCommand('ytsearch12:example', { flat: true, python: '/python' });
  assert.equal(normal.command, '/python');
  assert.ok(!normal.args.includes('--cookies-from-browser'));
  const browser = extractorCommand('https://www.youtube.com/watch?v=abcdefghijk', { container: 'openplay-auth-test' });
  assert.equal(browser.command, 'docker');
  assert.deepEqual(browser.args.slice(0, 13), ['exec','--user','1000:1000','openplay-auth-test',
    'flock','-n','-E','75','/tmp/openplay-youtube-playback.lock','timeout','--kill-after=1s','16s','/tmp/openplay-venv/bin/python']);
  const search = extractorCommand('ytsearch12:example', { container:'openplay-auth-test', flat:true });
  assert.ok(search.args.includes('/tmp/openplay-youtube-search.lock'));
  assert.ok(search.args.includes('20s'));
  assert.ok(browser.args.includes('firefox:/config/profile'));
  const inContainer = extractorCommand('x', { profile: true, python: '/tmp/openplay-venv/bin/python' });
  assert.equal(inContainer.command, '/tmp/openplay-venv/bin/python');
  assert.ok(inContainer.args.includes('firefox:/config/profile'));
  assert.throws(() => extractorCommand('x', {container:'valid',profile:true}));
  assert.throws(() => extractorCommand('x', {container:'--privileged'}));
  assert.throws(() => extractorCommand('x', {container:'x; whoami'}));
});
