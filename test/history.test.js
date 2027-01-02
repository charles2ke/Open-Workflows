const test = require('node:test');
const assert = require('node:assert/strict');
const History = require('../history');

const workflow = (name, ...steps) => ({ name, steps: steps.map(step => ({ id: step, name: step })) });

test('undoes and redoes changes and forgets redo after a new change', () => {
  const history = History.createHistory(workflow('A', 'one'));
  assert.equal(history.canUndo, false);
  history.record(workflow('A', 'one', 'two'));
  history.record(workflow('B', 'one', 'two'));
  assert.equal(history.undo().name, 'A');
  assert.deepEqual(history.undo().steps.map(step => step.name), ['one']);
  assert.equal(history.undo(), null);
  assert.equal(history.redo().steps.length, 2);
  history.record(workflow('C'));
  assert.equal(history.canRedo, false);
  assert.equal(history.undo().steps.length, 2);
});

test('undoes typing in one field together', () => {
  const history = History.createHistory(workflow('', 'a'));
  history.record(workflow('n', 'a'), 'name');
  history.record(workflow('ne', 'a'), 'name');
  history.record(workflow('ne', 'b'), 'step');
  assert.equal(history.undo().steps[0].name, 'a');
  assert.equal(history.undo().name, '');
  history.redo();
  history.record(workflow('new', 'a'), 'name');
  assert.equal(history.undo().name, 'ne', 'typing after undo or redo is a new change');
});

test('keeps snapshots separate from the workflow and limits them', () => {
  const live = workflow('A', 'one');
  const history = History.createHistory(live);
  live.steps[0].name = 'changed';
  history.record(live);
  assert.equal(history.undo().steps[0].name, 'one');
  for (let n = 0; n < History.MAX_CHANGES + 20; n++) history.record(workflow(String(n)));
  let count = 0;
  while (history.undo()) count++;
  assert.equal(count, History.MAX_CHANGES);
  history.reset(live);
  assert.equal(history.canRedo, false);
});
