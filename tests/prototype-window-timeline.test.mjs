import test from 'node:test';
import assert from 'node:assert/strict';
import {dragWindow, timelineSegments} from '../prototype/window-timeline.mjs';

const DAY = 86400;

test('the ruler splits at 06:00, not midnight, even for second-precision windows', () => {
  assert.deepEqual(timelineSegments(23 * 3600 + 1800, DAY), [[63000, 64800]]);
  assert.deepEqual(timelineSegments(22 * 3600 + 900, 7 * 3600 + 2700), [[58500, DAY], [0, 6300]]);
  assert.deepEqual(timelineSegments(21599, 21601), [[DAY - 1, DAY], [0, 1]]);
});

test('moving an overnight window across midnight preserves exact duration and seconds', () => {
  assert.deepEqual(dragWindow(86287, 1429, 'move', 900), [787, 2329]);
  assert.deepEqual(dragWindow(787, 2329, 'move', -900), [86287, 1429]);
  assert.deepEqual(dragWindow(23 * 3600 + 900, 23 * 3600 + 2700, 'move', 900), [23 * 3600 + 1800, DAY]);
});

test('all-day covers the entire ruler, stays anchored at midnight and can resize', () => {
  assert.deepEqual(timelineSegments(0, DAY), [[64800, DAY], [0, 64800]]);
  assert.deepEqual(dragWindow(0, DAY, 'move', 900), [0, DAY]);
  assert.deepEqual(dragWindow(0, DAY, 'start', 900), [900, DAY]);
  assert.deepEqual(dragWindow(0, DAY, 'end', -900), [0, DAY - 900]);
  assert.deepEqual(dragWindow(900, DAY, 'start', -900), [0, DAY]);
  assert.deepEqual(dragWindow(0, DAY - 900, 'end', 900), [0, DAY]);
});

test('a resize cannot turn a shorter window into an ambiguous equal-endpoint range', () => {
  assert.deepEqual(dragWindow(300, 600, 'start', 900), [599, 600]);
  assert.deepEqual(dragWindow(300, 600, 'end', -900), [300, 301]);
  assert.deepEqual(dragWindow(32400, 34200, 'end', DAY), [32400, 32399]);
  assert.deepEqual(dragWindow(32400, 34200, 'start', -DAY), [34201, 34200]);
});
