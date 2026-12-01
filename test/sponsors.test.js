import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSegments, segmentAt } from '../src/player/sponsors.js';

test('sorts, clamps, and merges overlapping sponsor segments', () => {
  const input = [{segment:[9,15],category:'sponsor'},{segment:[2,4],category:'intro'}, {segment:[3,6]}, {segment:[6,8]}, {segment:[-1,5]}, {segment:[8,8]}, {segment:[10,NaN]}];
  const result = normalizeSegments(input, 12);
  assert.deepEqual(result.map(s=>s.segment), [[2,8],[9,12]]);
  assert.equal(segmentAt(result,2).category,'intro');
  assert.equal(segmentAt(result,8),undefined);
  assert.equal(segmentAt(result,11).category,'sponsor');
  assert.equal(segmentAt(result,12),undefined);
  assert.deepEqual(normalizeSegments(null),[]);
});
