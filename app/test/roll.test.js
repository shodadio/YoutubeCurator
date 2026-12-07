import test from 'node:test';
import assert from 'node:assert/strict';
import { nextInQueue, rollTarget } from '../public/roll.js';

const queue = ['a', 'b', 'c'];
const library = ['a', 'b', 'c', 'd'];
const noneWatched = [];

test('next is the card below this one, and there is none after the last', () => {
  assert.equal(nextInQueue(queue, 'a'), 'b');
  assert.equal(nextInQueue(queue, 'b'), 'c');
  assert.equal(nextInQueue(queue, 'c'), '');
  assert.equal(nextInQueue(queue, 'gone'), '');
  assert.equal(nextInQueue([], 'a'), '');
});

test('with the roll off, the end of a video opens nothing', () => {
  assert.equal(rollTarget({ queueIds: queue, libraryIds: library, watchedIds: noneWatched, id: 'a', autoRoll: false }), '');
});

test('with the roll on, the next card on screen opens first', () => {
  assert.equal(rollTarget({ queueIds: queue, libraryIds: library, watchedIds: noneWatched, id: 'a', autoRoll: true }), 'b');
});

test('when the screen runs out of cards, the roll continues through the library', () => {
  // New shows one card per channel, so its queue can end while the library has more.
  assert.equal(rollTarget({ queueIds: ['a'], libraryIds: library, watchedIds: noneWatched, id: 'a', autoRoll: true }), 'b');
  assert.equal(rollTarget({ queueIds: ['a', 'c'], libraryIds: library, watchedIds: noneWatched, id: 'c', autoRoll: true }), 'd');
});

test('the roll skips videos already watched when it leaves the screen', () => {
  assert.equal(rollTarget({ queueIds: ['a'], libraryIds: library, watchedIds: ['b'], id: 'a', autoRoll: true }), 'c');
});

test('nothing opens when the library itself has nothing unwatched left', () => {
  assert.equal(rollTarget({ queueIds: ['d'], libraryIds: library, watchedIds: [], id: 'd', autoRoll: true }), '');
  assert.equal(rollTarget({ queueIds: ['a'], libraryIds: library, watchedIds: ['b', 'c', 'd'], id: 'a', autoRoll: true }), '');
});

test('a video missing from the library still walks the unwatched ones from the top', () => {
  assert.equal(rollTarget({ queueIds: ['gone'], libraryIds: library, watchedIds: [], id: 'gone', autoRoll: true }), 'a');
});
