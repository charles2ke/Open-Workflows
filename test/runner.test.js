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

test('records the input and variables of each step', () => {
  const result = Runner.runSteps(steps(), 'It is great');
  assert.equal(result.paused, null);
  assert.deepEqual(result.trace.map(item => item.input), ['', 'It is great', 'Summary: It is great (sentiment: positive)', 'Summary: It is great (sentiment: positive)']);
  assert.deepEqual(result.trace[1].variables, { feedback: 'It is great', output: 'Summary: It is great (sentiment: positive)' });
  assert.deepEqual(result.variables, { feedback: 'It is great', output: 'Team: Summary: It is great (sentiment: positive)' });
});

test('pauses before a step when a limit is given', () => {
  const result = Runner.runSteps(steps(), 'It works', { limit: 2 });
  assert.equal(result.status, 'Paused');
  assert.equal(result.paused, 2);
  assert.equal(result.steps, 2);
  assert.deepEqual(result.trace.map(item => item.status), ['Done', 'Done', 'Pending', 'Pending']);
  assert.equal(result.trace[2].input, 'Summary: It works (sentiment: neutral)');
  assert.equal(result.trace[3].input, '');
  assert.equal(result.trace[2].variables, null);
  assert.deepEqual(result.variables, { feedback: 'It works', output: 'Summary: It works (sentiment: neutral)' });

  const start = Runner.runSteps(steps(), 'It works', { limit: 0 });
  assert.equal(start.status, 'Paused');
  assert.equal(start.paused, 0);
  assert.equal(start.steps, 0);
  assert.deepEqual(start.variables, { feedback: '', output: '' });
});

test('finishes normally when the limit covers every step', () => {
  for (const limit of [4, 10, undefined, -1, 1.5]) {
    const result = Runner.runSteps(steps(), 'It works', { limit });
    assert.equal(result.status, 'Completed');
    assert.equal(result.paused, null);
    assert.equal(result.output, 'Team: Summary: It works (sentiment: neutral)');
  }
});

test('a condition that stops before the limit skips later steps instead of pausing', () => {
  const result = Runner.runSteps(steps(), '', { limit: 3 });
  assert.equal(result.status, 'Stopped');
  assert.equal(result.paused, null);
  assert.deepEqual(result.trace.map(item => item.status), ['Done', 'Done', 'Stopped', 'Skipped']);
  assert.equal(result.trace[3].input, '');
});

test('finds where to pause for the next breakpoint', () => {
  const workflow = steps();
  assert.equal(Runner.nextPause(workflow, -1, ['t', 'c']), 0);
  assert.equal(Runner.nextPause(workflow, 0, ['t', 'c']), 2);
  assert.equal(Runner.nextPause(workflow, 2, ['t', 'c']), 4);
  assert.equal(Runner.nextPause(workflow, -1, new Set(['a'])), 3);
  assert.equal(Runner.nextPause(workflow, -1, []), 4);
  assert.equal(Runner.nextPause(workflow, -1, ['missing']), 4);
  assert.equal(Runner.nextPause(undefined, -1, ['t']), 0);
});

test('memory steps save the output under their key and pass it on unchanged', () => {
  const workflow = [...steps().slice(0, 2), { id: 'm', type: 'memory', name: 'Remember', config: ' Last summary ' }, steps()[3]];
  const memory = [{ key: 'last summary', value: 'Old', at: 'x' }];
  const result = Runner.runSteps(workflow, 'It works', { memory, at: 'now' });
  assert.equal(result.status, 'Completed');
  assert.equal(result.output, 'Team: Summary: It works (sentiment: neutral)');
  assert.equal(result.trace[2].output, 'Saved to memory as “Last summary”. Previous value: Old');
  assert.equal(result.trace[3].input, 'Summary: It works (sentiment: neutral)');
  assert.deepEqual(result.memory, [{ key: 'Last summary', value: 'Summary: It works (sentiment: neutral)', at: 'now' }]);
  assert.deepEqual(memory, [{ key: 'last summary', value: 'Old', at: 'x' }]);

  const first = Runner.runSteps(workflow, 'It works');
  assert.equal(first.trace[2].output, 'Saved to memory as “Last summary”. Previous value: (none)');
  assert.equal(first.memory.length, 1);
});

test('memory steps do not save without a key, when skipped or before a pause', () => {
  const memoryStep = config => ({ id: 'm', type: 'memory', name: 'Remember', config });
  const noKey = Runner.runSteps([steps()[0], memoryStep('  ')], 'Hi');
  assert.equal(noKey.trace[1].output, 'No memory key set; nothing was saved.');
  assert.deepEqual(noKey.memory, []);
  const workflow = [...steps().slice(0, 3), memoryStep('key')];
  assert.deepEqual(Runner.runSteps(workflow, '  ').memory, []);
  assert.deepEqual(Runner.runSteps(workflow, 'Hi', { limit: 3 }).memory, []);
  assert.equal(Runner.runSteps(workflow, 'Hi', { limit: 4 }).memory.length, 1);
  assert.deepEqual(Runner.runSteps([], 'Hi', { memory: [{ key: 'a', value: '', at: '' }] }).memory, [{ key: 'a', value: '', at: '' }]);
});
