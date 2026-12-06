import test from 'node:test';
import assert from 'node:assert/strict';
import { nextInQueue, openAfterEnd } from '../public/roll.js';

const queue = ['a', 'b', 'c'];

test('next is the card below this one, and there is none after the last', () => {
  assert.equal(nextInQueue(queue, 'a'), 'b');
  assert.equal(nextInQueue(queue, 'b'), 'c');
  assert.equal(nextInQueue(queue, 'c'), '');
  assert.equal(nextInQueue(queue, 'gone'), '');
  assert.equal(nextInQueue([], 'a'), '');
});

test('with the roll on, the end of a video opens the next card', () => {
  assert.equal(openAfterEnd({ ids: queue, id: 'a', autoRoll: true }), 'b');
});

test('with the roll off, the end of a video opens nothing', () => {
  assert.equal(openAfterEnd({ ids: queue, id: 'a', autoRoll: false }), '');
});

test('the end of the list opens nothing, roll or no roll', () => {
  assert.equal(openAfterEnd({ ids: queue, id: 'c', autoRoll: true }), '');
  assert.equal(openAfterEnd({ ids: queue, id: 'c', autoRoll: false }), '');
});
