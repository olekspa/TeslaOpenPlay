import test from 'node:test';
import assert from 'node:assert/strict';
import { extractorCommand } from '../extractor-command.mjs';

test('browser extraction is explicit, isolated and validates the container name', () => {
  const normal = extractorCommand('ytsearch12:example', { flat: true, python: '/python' });
  assert.equal(normal.command, '/python');
  assert.ok(!normal.args.includes('--cookies-from-browser'));
  const browser = extractorCommand('https://www.youtube.com/watch?v=abcdefghijk', { container: 'openplay-auth-test' });
  assert.equal(browser.command, 'docker');
  assert.deepEqual(browser.args.slice(0, 5), ['exec','--user','1000:1000','openplay-auth-test','/tmp/openplay-venv/bin/python']);
  assert.ok(browser.args.includes('firefox:/config/profile'));
  const inContainer = extractorCommand('x', { profile: true, python: '/tmp/openplay-venv/bin/python' });
  assert.equal(inContainer.command, '/tmp/openplay-venv/bin/python');
  assert.ok(inContainer.args.includes('firefox:/config/profile'));
  assert.throws(() => extractorCommand('x', {container:'valid',profile:true}));
  assert.throws(() => extractorCommand('x', {container:'--privileged'}));
  assert.throws(() => extractorCommand('x', {container:'x; whoami'}));
});
