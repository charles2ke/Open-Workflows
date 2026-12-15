const test = require('node:test');
const assert = require('node:assert/strict');
const Runner = require('../runner');

const steps = () => [
  { id: 't', type: 'trigger', name: 'Feedback', config: 'The product is easy to use.' },
  { id: 's', type: 'agent', name: 'Summarize', config: '' },
  { id: 'c', type: 'condition', name: 'Check', config: '' },
  { id: 'a', type: 'action', name: 'Send', config: 'Team' },
];

test('runs the sample feedback and traces each step', () => {
  const result = Runner.runSteps(steps());
  assert.equal(result.status, 'Completed');
  assert.equal(result.steps, 4);
  assert.equal(result.output, 'Team: Summary: The product is easy to use. (sentiment: positive)');
  assert.deepEqual(result.trace.map(item => [item.id, item.status]), [['t', 'Done'], ['s', 'Done'], ['c', 'Passed'], ['a', 'Done']]);
  assert.equal(result.trace[0].output, 'The product is easy to use.');
});

test('uses test input instead of the trigger sample without changing the workflow', () => {
  const workflow = steps();
  const result = Runner.runSteps(workflow, '  Reporting is slow  ');
  assert.equal(result.output, 'Team: Summary: Reporting is slow (sentiment: negative)');
  assert.equal(workflow[0].config, 'The product is easy to use.');
  assert.equal(Runner.runSteps(workflow, 'It works').output, 'Team: Summary: It works (sentiment: neutral)');
});

test('stops at a condition when the input is empty and skips later steps', () => {
  const result = Runner.runSteps(steps(), '   ');
  assert.equal(result.status, 'Stopped');
  assert.equal(result.steps, 3);
  assert.equal(result.output, 'Condition not met: feedback is empty.');
  assert.deepEqual(result.trace.map(item => item.status), ['Done', 'Done', 'Stopped', 'Skipped']);
});

test('truncates long input in the summary', () => {
  const result = Runner.runSteps(steps(), 'x'.repeat(200));
  assert.equal(result.trace[1].output, `Summary: ${'x'.repeat(180)}… (sentiment: neutral)`);
});

test('requires a trigger as the first step', () => {
  for (const workflow of [[], undefined, steps().slice(1)]) {
    const result = Runner.runSteps(workflow, 'input');
    assert.equal(result.error, Runner.NO_TRIGGER);
    assert.deepEqual(result.trace, []);
  }
});
