import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestGate } from '../ui/request-gate.ts';

test('project switches invalidate pending view responses and later same-channel requests supersede earlier ones', () => {
  const gate = new RequestGate('project-a');
  const pendingTask = gate.begin('task-detail');
  const pendingSearch = gate.begin('search');
  const pendingPage = gate.begin('task-page');
  const pendingChat = gate.begin('chat');
  const pendingReview = gate.begin('review-resolution');

  gate.selectProject('project-b');
  assert.equal(pendingTask(), false);
  assert.equal(pendingSearch(), false);
  assert.equal(pendingPage(), false);
  assert.equal(pendingChat(), false, 'a delayed chat response from project A cannot be committed to project B state');
  assert.equal(pendingReview(), false, 'a delayed review callback cannot refresh project B after resolving project A');

  const firstTask = gate.begin('task-detail');
  const secondTask = gate.begin('task-detail');
  assert.equal(firstTask(), false);
  assert.equal(secondTask(), true);

  gate.cancel('task-detail');
  assert.equal(secondTask(), false);
});
