import test from 'node:test';
import assert from 'node:assert/strict';
import { audioTimelineOrigin } from '../src/player/timeline.js';

test('muxed tracks preserve their shared presentation timeline', () => {
  // An audio packet timestamped 1.2 on a video timeline starting at 0.2
  // must be scheduled one second after video starts, not at the start.
  assert.equal(1.2 - audioTimelineOrigin(0.2, 1.2, false), 1);
  assert.equal(audioTimelineOrigin(0.2, -0.1, false), 0.2);
});

test('separately extracted tracks retain independent origins', () => {
  assert.equal(audioTimelineOrigin(0.2, 1.2, true), 1.2);
  assert.equal(audioTimelineOrigin(0.2, -0.1, true), -0.1);
});
