import test from 'node:test';
import assert from 'node:assert/strict';
import { createListeningList, resilientRead } from '../src/player/continuity.js';

const item = { id: 'abcdefghijk', title: 'Sample', duration: 60, url: 'secret' };
test('only safe YouTube fields survive reload, with queue order and resume', () => {
  let raw;
  const storage = { setItem(_, value) { raw = value; }, getItem() { return raw; } };
  const list = createListeningList(storage);
  list.add('youtube', item);
  list.add('youtube', { ...item, id: 'abcdefghijl' });
  list.add('youtube', item, true);
  list.add('jellyfin', { id: 'private', name: 'private' });
  list.record(item, 11.7);
  list.record({ ...item, live: true }, 30);
  assert.doesNotMatch(raw, /secret|private/);
  const restored = createListeningList(storage);
  assert.deepEqual(restored.queue.map(row => row.item.id), [item.id, 'abcdefghijl']);
  assert.equal(restored.resume(item.id), 11);
  restored.record(item, 0, true);
  assert.equal(restored.resume(item.id), 0);
  restored.remember = false;
  restored.persist();
  assert.deepEqual(createListeningList(storage).history, []);
});

test('failed offline reads resume once or cancel immediately when replaced', async () => {
  const target = new EventTarget();
  target.navigator = { onLine: false };
  const controller = new AbortController();
  const events = [];
  let count = 0;
  const read = () => resilientRead(async () => {
    if (++count % 2) throw new TypeError('offline');
    return { status: 401 };
  }, '/', {}, controller.signal, n => events.push(n), target);
  const first = read();
  await Promise.resolve();
  assert.equal(count, 1);
  target.dispatchEvent(new Event('online'));
  assert.equal((await first).status, 401);
  const second = read();
  await Promise.resolve();
  controller.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.deepEqual(events, [1, -1, 1, -1]);
  assert.equal(count, 3);
});
