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

test('rejects oversized reference expansion before building the expanded text', () => {
  const result = Runner.runSteps([start('x'.repeat(60_000)), step('action', 'Repeat', '{{feedback}}{{feedback}}')]);
  assert.equal(result.status, 'Failed');
  assert.match(result.failure.message, /text is too long after replacing references/);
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

const step = (type, name, config = '', settings = {}) => ({ id: name, type, name, config, ...settings });
const start = (config = '') => step('trigger', 'Start', config);
const summary = result => result.trace.map(item => `${item.name}: ${item.status}`);

test('conditions test values', () => {
  const check = (left, operator, right, input = 'x') => Runner.runSteps([start(input), step('condition', 'Check', '', { left, operator, right })]);
  for (const [left, operator, right, input, passed] of [
    ['', '', '', 'text', true], ['', 'empty', '', '', true], ['{{feedback}}', 'equals', 'hello', 'Hello ', true], ['{{feedback}}', 'not_equals', 'hello', 'Hello', false],
    ['{{feedback}}', 'contains', 'URGENT', 'this is urgent', true], ['{{feedback}}', 'not_contains', 'urgent', 'this is urgent', false],
    ['{{feedback.total}}', 'greater', '100', '{"total":180}', true], ['{{feedback.total}}', 'less', '100', '{"total":180}', false], ['9', 'greater', '10', '', false],
    ['{{feedback}}', 'matches', '^order-\\d+$', 'Order-42', true],
  ]) assert.equal(check(left, operator, right, input).status, passed ? 'Completed' : 'Stopped', `${left} ${operator} ${right}`);
  assert.equal(check('{{feedback}}', 'contains', 'y').output, 'Condition not met: {{feedback}} contains “y” is not true.');
  assert.equal(check('{{feedback}}', 'greater', '1').failure.message, '“x” is not a number');
  assert.match(check('{{feedback}}', 'matches', '(').failure.message, /pattern is not valid/);
  assert.equal(check('', 'not_empty', '{{missing}}').status, 'Completed');
  assert.equal(check('', 'empty', '{{missing}}', '').status, 'Completed');
  assert.equal(check('', 'equals', '{{missing}}').status, 'Failed');
});

test('branches run one path and join again', () => {
  const workflow = [start(), step('condition', 'Check', '', { operator: 'contains', right: 'a', left: '{{feedback}}', otherwise: 'branch' }), step('action', 'Yes', 'yes'), step('else', 'Otherwise'), step('action', 'No', 'no'), step('merge', 'Merge'), step('action', 'End', 'end')];
  const yes = Runner.runSteps(workflow, 'a');
  assert.equal(yes.output, 'end: yes: a');
  assert.deepEqual(summary(yes), ['Start: Done', 'Check: Passed', 'Yes: Done', 'Otherwise: Skipped', 'No: Skipped', 'Merge: Done', 'End: Done']);
  const no = Runner.runSteps(workflow, 'b');
  assert.equal(no.output, 'end: no: b');
  assert.deepEqual(summary(no), ['Start: Done', 'Check: Not met', 'Yes: Skipped', 'Otherwise: Done', 'No: Done', 'Merge: Done', 'End: Done']);
  const withoutElse = workflow.filter(item => !['Otherwise', 'No'].includes(item.name));
  assert.equal(Runner.runSteps(withoutElse, 'b').output, 'end: b');
  assert.match(Runner.runSteps(workflow.filter(item => item.name !== 'Merge'), 'a').error, /needs a Merge/);
});

test('a branching condition that continues after an error takes the next step', () => {
  const workflow = [
    start('x'),
    step('condition', 'Check', '', { left: '{{feedback}}', operator: 'greater', right: '1', otherwise: 'branch', onError: 'continue' }),
    step('action', 'Yes', 'yes'),
    step('else', 'Otherwise'),
    step('action', 'No', 'no'),
    step('merge', 'Merge'),
    step('action', 'After', 'after'),
  ];
  const result = Runner.runSteps(workflow);
  assert.equal(result.status, 'Completed');
  assert.deepEqual(summary(result), ['Start: Done', 'Check: Failed', 'Yes: Done', 'Otherwise: Skipped', 'No: Skipped', 'Merge: Done', 'After: Done']);
  assert.equal(result.output, 'after: yes: x');
});

test('loops run for every item and merge the results', () => {
  const workflow = [start(), step('loop', 'Each'), step('action', 'Row', '{{index}}'), step('merge', 'Merge'), step('action', 'End', 'end')];
  const result = Runner.runSteps(workflow, 'a\n\nb');
  assert.equal(result.output, 'end: 1: a\n2: b');
  assert.deepEqual(result.trace.filter(item => item.name === 'Row').map(item => [item.round, item.variables.item]), [['1 of 2', 'a'], ['2 of 2', 'b']]);
  assert.equal(Object.hasOwn(result.variables, 'item'), false);
  assert.equal(Runner.runSteps(workflow, '[{"n":1},2]').output, 'end: 1: {"n":1}\n2: 2');
  assert.deepEqual(summary(Runner.runSteps(workflow, '[]')), ['Start: Done', 'Each: Done', 'Row: Skipped', 'Merge: Done', 'End: Done']);
  assert.match(Runner.runSteps(workflow, '{"a":1}').failure.message, /not a list/);
  assert.match(Runner.runSteps(workflow, 'x\n'.repeat(101)).failure.message, /up to 100 items/);
  const nested = [start('a\nb'), step('loop', 'Outer'), step('loop', 'Inner', '[1,2]'), step('action', 'Cell', '{{item}}'), step('merge', 'M1'), step('merge', 'M2')];
  assert.deepEqual(Runner.runSteps(nested).trace.filter(item => item.name === 'Cell').map(item => item.round), ['1 of 2, 1 of 2', '1 of 2, 2 of 2', '2 of 2, 1 of 2', '2 of 2, 2 of 2']);
  const large = [start(JSON.stringify(Array(100).fill(1))), step('loop', 'Outer'), step('loop', 'Inner', JSON.stringify(Array(100).fill(1))), step('action', 'Cell'), step('merge', 'M1'), step('merge', 'M2')];
  const stopped = Runner.runSteps(large);
  assert.equal(stopped.status, 'Failed');
  assert.match(stopped.failure.message, /up to 1000 steps/);
});

test('fails an oversized loop merge through the error path', () => {
  const workflow = [
    start('["a","b"]'),
    step('loop', 'Each'),
    step('code', 'Row', 'return "x".repeat(60000);'),
    step('merge', 'Merge'),
    step('error', 'On error'),
    step('action', 'Report', '{{error.message}}'),
  ];
  const result = Runner.runSteps(workflow);
  assert.equal(result.status, 'Error handled');
  assert.match(result.failure.message, /Merged output can have up to 100000 characters/);
  assert.equal(result.trace.find(item => item.name === 'Merge').status, 'Failed');
  assert.equal(result.trace.at(-1).name, 'Report');
});

test('later steps read earlier results and saved variables', () => {
  const workflow = [start(), step('agent', 'Summarize feedback', '', { saveAs: 'summary' }), step('code', 'Count', 'return { words: feedback.split(" ").length, shout: vars.summary.toUpperCase() };'), step('action', 'Send', '{{count.output.words}} words | {{summary}} | {{summarize_feedback.status}}')];
  const result = Runner.runSteps(workflow, 'It works');
  assert.equal(result.trace[3].output.split(': {')[0], '2 words | Summary: It works (sentiment: neutral) | Done');
  assert.equal(result.variables.summary, 'Summary: It works (sentiment: neutral)');
  assert.equal(result.trace[1].variables.summary, result.variables.summary);
  assert.equal(result.references.summarize_feedback.input, 'It works');
  assert.equal(result.references.count.output, '{"words":2,"shout":"SUMMARY: IT WORKS (SENTIMENT: NEUTRAL)"}');
  const fields = Runner.runSteps([start('x'), step('code', 'Count', 'return { words: 2 };'), step('action', 'Use', '{{count.words}}/{{count.output.words}}/{{count.status}}')]);
  assert.equal(fields.trace[2].output.split(': {')[0], '2/2/Done');
  const collisions = Runner.runSteps([
    start('x'),
    step('code', 'Fetch', 'return { id: 7, status: "json-status", output: "json-output" };'),
    step('action', 'Use', '{{fetch.id}}/{{fetch.status}}/{{fetch.output.status}}/{{fetch.output.output}}'),
  ]);
  assert.equal(collisions.trace[2].output.split(': {')[0], '7/Done/json-status/json-output');
  assert.equal(Runner.runSteps([start('x'), step('action', 'A', '{{later}}|'), step('action', 'Later', 'y')]).trace[1].output, '|: x', 'a step that has not run yet is empty');
  assert.equal(Runner.runSteps([start('x'), step('action', 'A', '{{nothing}}')]).failure.message, '{{nothing}} does not match a step or variable');
  assert.equal(Runner.runSteps([start('{{feedback}} {{nope}}'), step('action', 'A', '{{feedback}}')]).output, '{{feedback}} {{nope}}: {{feedback}} {{nope}}', 'input is not expanded');
  const memory = [{ key: 'Last digest', value: 'Old', at: '' }];
  assert.equal(Runner.runSteps([start('x'), step('action', 'A', '{{memory.last digest}}')], undefined, { memory }).output, 'Old: x');
});

test('sub-workflow conditions that stop also stop their caller', () => {
  const helper = { name: 'Helper', steps: [start(), step('condition', 'Check', '', { left: '{{feedback}}' })] };
  const workflow = [start(), step('workflow', 'Call', 'helper'), step('action', 'After', 'after')];
  const result = Runner.runSteps(workflow, '', { workflows: [helper] });
  assert.equal(result.status, 'Stopped');
  assert.equal(result.trace[1].status, 'Stopped');
  assert.equal(result.trace[1].children[1].status, 'Stopped');
  assert.equal(result.trace[2].status, 'Skipped');
});

test('a rejected sub-workflow cannot continue through caller error handling', () => {
  const helper = { name: 'Helper', steps: [start(), step('approval', 'Review', 'Approve?', { preview: 'fail' })] };
  for (const [settings, withErrorPath] of [[{ onError: 'continue' }, false], [{}, true]]) {
    const workflow = [
      start(),
      step('workflow', 'Call', 'helper', settings),
      step('action', 'After', 'after'),
      ...(withErrorPath ? [step('error', 'On error'), step('action', 'Report', 'report')] : []),
    ];
    const result = Runner.runSteps(workflow, undefined, { workflows: [helper] });
    assert.equal(result.status, 'Rejected');
    assert.equal(result.trace[1].status, 'Rejected');
    assert.equal(result.trace[1].children[1].status, 'Rejected');
    assert.equal(result.trace[2].status, 'Skipped');
    if (withErrorPath) {
      assert.deepEqual(result.trace.slice(3).map(item => item.status), ['Skipped', 'Skipped']);
    }
  }
});

test('HTTP URL references reject path dot segments but allow query values', () => {
  const path = [start('..'), step('action', 'Call', '', { kind: 'http', url: 'https://a.example/users/{{feedback}}/send' })];
  const rejected = Runner.runSteps(path);
  assert.equal(rejected.status, 'Failed');
  assert.match(rejected.failure.message, /dot segment/);

  for (const [url, input] of [
    ['https://a.example/{{feedback.a}}{{feedback.b}}/send', { a: '.', b: '.' }],
    ['https://a.example/.{{feedback.a}}/send', { a: '.' }],
    ['https://a.example/%2e{{feedback.a}}/send', { a: '.' }],
    ['https://a.example/items/.\t{{feedback.a}}/target', { a: '.' }],
    ['https://a.example/items/%2e\r{{feedback.a}}/target', { a: '.' }],
    ['https://a.example/items/\n{{feedback.a}}/target', { a: '' }],
    ['https://a.example/x\\{{feedback.a}}/send', { a: '..' }],
    ['https://a.example/users/{{feedback.part/name}}/send', { 'part/name': '..' }],
    ['https://a.example/users/{{feedback.part?name}}/send', { 'part?name': '..' }],
    ['https://a.example/users/{{feedback.part#name}}/send', { 'part#name': '..' }],
    ['https://a.example/users/{{feedback.part\\name}}/send', { 'part\\name': '..' }],
  ]) {
    const result = Runner.runSteps([
      start(JSON.stringify(input)),
      step('action', 'Call', '', { kind: 'http', url }),
    ]);
    assert.equal(result.status, 'Failed', url);
    assert.match(result.failure.message, /dot segment/);
  }

  for (const [url, input] of [
    ['https://a.example/users?q={{feedback}}', '..'],
    ['https://a.example/users?q={{feedback.part/name}}', { 'part/name': '..' }],
    ['https://a.example/users?q={{feedback.part?name}}', { 'part?name': '..' }],
    ['https://a.example/users?q={{feedback.part#name}}', { 'part#name': '..' }],
    ['https://a.example/users?q={{feedback.part\\name}}', { 'part\\name': '..' }],
    ['https://a.example/items/ok?q=.\t{{feedback}}', '.'],
    ['https://a.example/items/part\t{{feedback}}/send', '.'],
  ]) {
    const query = [start(typeof input === 'string' ? input : JSON.stringify(input)), step('action', 'Call', '', { kind: 'http', url })];
    assert.match(Runner.runSteps(query).status, /Completed/, url);
  }
});

test('HTTP actions do not send a normalized dot-segment destination', async () => {
  const workflow = [start('.'), step('action', 'Delete', '', { kind: 'http', method: 'DELETE', url: 'https://a.example/items/.\t{{feedback}}/target' })];
  const seen = [];
  const result = await Runner.runAsync(workflow, undefined, {}, effect => { seen.push(effect); return { ok: true, output: 'sent' }; });
  assert.equal(result.status, 'Failed');
  assert.match(result.failure.message, /dot segment/);
  assert.deepEqual(seen, []);
});

test('HTTP URL references reject empty path segments but allow empty query values', () => {
  for (const input of ['{}', '{"id":""}']) {
    const result = Runner.runSteps([
      start(input),
      step('action', 'Delete', '', { kind: 'http', method: 'DELETE', url: 'https://a.example/items/{{feedback.id}}' }),
    ]);
    assert.equal(result.status, 'Failed', input);
    assert.match(result.failure.message, /empty/);
  }

  const query = Runner.runSteps([
    start('{}'),
    step('action', 'Call', '', { kind: 'http', url: 'https://a.example/items?id={{feedback.id}}' }),
  ]);
  assert.equal(query.status, 'Completed');
});

test('HTTP actions encode values for where they are used', async () => {
  const seen = [];
  const workflow = [start(), step('action', 'Call', '', { kind: 'http', url: 'https://a.example/{{feedback.name}}?q={{feedback.name}}', body: '{"name": "{{feedback.name}}", "n": {{feedback.n}}, "all": {{feedback}}}' })];
  const input = JSON.stringify({ name: 'a"/../b&c', n: 3 });
  await Runner.runAsync(workflow, input, {}, effect => { seen.push(effect); return { ok: true, output: 'fine' }; });
  assert.equal(seen[0].url, 'https://a.example/a%22%2F..%2Fb%26c?q=a%22%2F..%2Fb%26c');
  assert.deepEqual(JSON.parse(seen[0].body), { name: 'a"/../b&c', n: 3, all: input });
  const missing = Runner.runSteps(workflow, 'plain');
  assert.equal(missing.status, 'Failed');
  assert.match(missing.failure.message, /empty/);
});

test('JSON body references track escaped quotes and multiple string contexts', async () => {
  const body = '{"a":"escaped \\"{{feedback.value}}","b":{{feedback.count}},"c":"{{feedback.value}}/{{feedback.value}}"}';
  const seen = [];
  const workflow = [start(), step('action', 'Call', '', { kind: 'http', url: 'https://a.example/', body })];
  await Runner.runAsync(workflow, JSON.stringify({ value: 'a"b', count: 3 }), {}, effect => { seen.push(effect); return { ok: true, output: 'fine' }; });
  assert.deepEqual(JSON.parse(seen[0].body), { a: 'escaped "a"b', b: 3, c: 'a"b/a"b' });
});

test('many empty JSON body references are expanded without rescanning prefixes', async () => {
  const body = `{"a":"${'{{feedback.missing}}'.repeat(5000)}"}`;
  const seen = [];
  const workflow = [start('{}'), step('action', 'Call', '', { kind: 'http', url: 'https://a.example/', body })];
  await Runner.runAsync(workflow, undefined, {}, effect => { seen.push(effect); return { ok: true, output: 'fine' }; });
  assert.deepEqual(JSON.parse(seen[0].body), { a: '' });
});

test('repeated references parse the input once per expansion', () => {
  const input = JSON.stringify({ value: 'x', padding: 'x'.repeat(95000) });
  const original = JSON.parse;
  let count = 0;
  JSON.parse = (...args) => { if (args[0] === input) count++; return original(...args); };
  try {
    const result = Runner.runSteps([start(input), step('action', 'Call', '', { kind: 'http', url: 'https://a.example/', body: '{{feedback.value}}'.repeat(5000) })]);
    assert.equal(result.status, 'Completed');
    assert.equal(count, 1);
  } finally {
    JSON.parse = original;
  }
});

test('reference expansion uses fresh values on later steps', async () => {
  const action = name => step('action', name, '', { kind: 'http', url: 'https://a.example/', body: '{{output.value}}/{{output.value}}' });
  const bodies = [];
  const result = await Runner.runAsync([start('{"value":"old"}'), action('First'), action('Second')], undefined, {}, effect => {
    bodies.push(effect.body);
    return { ok: true, output: '{"value":"new"}' };
  });
  assert.equal(result.status, 'Completed');
  assert.deepEqual(bodies, ['old/old', 'new/new']);
});

test('failed steps are retried, then use the error path', () => {
  const call = settings => step('action', 'Call', '', { kind: 'http', url: 'https://a.example/', retries: '2', ...settings });
  const workflow = settings => [start('x'), call(settings), step('action', 'After', 'after'), step('error', 'On error'), step('action', 'Report', '{{error.step}}: {{error.message}}')];
  const failed = Runner.runSteps(workflow({ preview: 'fail' }));
  assert.equal(failed.status, 'Error handled');
  assert.equal(failed.trace[1].attempts, 3);
  assert.equal(failed.output, 'Call: Simulated failure: x');
  assert.deepEqual(summary(failed), ['Start: Done', 'Call: Failed', 'After: Skipped', 'On error: Done', 'Report: Done']);
  const recovered = Runner.runSteps(workflow({ preview: 'fail_once', sample: 'ok' }));
  assert.equal(recovered.status, 'Completed');
  assert.equal(recovered.trace[1].attempts, 2);
  assert.equal(recovered.output, 'after: ok');
  assert.deepEqual(summary(recovered).slice(-2), ['On error: Skipped', 'Report: Skipped']);
  assert.equal(Runner.runSteps(workflow({ preview: 'fail', onError: 'continue' })).output, 'after: x');
  assert.equal(Runner.runSteps(workflow({ preview: 'fail' }).slice(0, 3)).status, 'Failed');
});

test('retries wait longer each time and stop when they cannot help', async () => {
  const workflow = [start('x'), step('action', 'Call', '', { kind: 'http', url: 'https://a.example/', retries: '3', retryDelay: '2' })];
  const waits = [];
  const failing = retry => effect => { if (effect.type === 'wait') { waits.push(effect.ms); return { ok: true }; } return { ok: false, error: 'HTTP 500', retry }; };
  assert.equal((await Runner.runAsync(workflow, 'x', {}, failing(true))).trace[1].attempts, 4);
  assert.deepEqual(waits, [2000, 4000, 8000]);
  assert.equal((await Runner.runAsync(workflow, 'x', {}, failing(false))).trace[1].attempts, 1);
});

test('approval steps wait and continue without repeating earlier work', async () => {
  const workflow = [start('v1'), step('action', 'Call', '', { kind: 'http', url: 'https://a.example/' }), step('approval', 'Review', 'Ship {{feedback}}?'), step('action', 'Go', 'go')];
  let calls = 0;
  const act = () => { calls++; return { ok: true, output: 'built' }; };
  const waiting = await Runner.runAsync(workflow, 'v1', {}, act);
  assert.equal(waiting.status, 'Waiting');
  assert.deepEqual(waiting.waiting, { step: 'Review', message: 'Ship v1?' });

  assert.deepEqual(summary(waiting), ['Start: Done', 'Call: Done', 'Review: Waiting', 'Go: Pending']);
  const approved = await Runner.runAsync(workflow, 'v1', { journal: [...waiting.journal, { ok: true, approved: true, note: 'ok' }] }, act);
  assert.equal(approved.output, 'go: built');
  assert.equal(calls, 1);
  const rejected = Runner.runSteps(workflow, 'v1', { approvals: 'ask', journal: [...waiting.journal, { ok: true, approved: false }] });
  assert.equal(rejected.status, 'Rejected');
  assert.equal(Runner.runSteps(workflow, 'v1').status, 'Completed', 'live tests simulate an answer');
});

test('response budget preserves approvals and uses the full allowance on replay', async () => {
  const workflow = [start('x'), step('action', 'First', '', { kind: 'http', url: 'https://a.example/' }), step('approval', 'Review', 'Approve?'), step('action', 'Second', '', { kind: 'http', url: 'https://a.example/' }), step('approval', 'Again', 'Approve again?')];
  const response = { ok: true, output: '', fields: { data: 'x'.repeat(120000) } };
  let calls = 0;
  const act = () => { calls++; return response; };
  const first = await Runner.runAsync(workflow, 'x', {}, act);
  const note = '"'.repeat(500);
  const second = await Runner.runAsync(workflow, 'x', { journal: [...first.journal, { ok: true, approved: true, note }] }, act);
  assert.equal(second.status, 'Waiting');
  assert.equal(second.trace[2].status, 'Approved');
  assert.equal(second.journal[1].note, note);
  assert.deepEqual(second.journal[2], response);
  const complete = await Runner.runAsync(workflow, 'x', { journal: [...second.journal, { ok: true, approved: true, note: 'yes' }] }, act);
  assert.equal(complete.status, 'Completed');
  assert.equal(calls, 2);
  const preview = Runner.runSteps(workflow, 'x', { approvals: 'ask', journal: [...second.journal, { ok: true, approved: true, note: 'yes' }] });
  assert.equal(preview.status, 'Completed');
});

test('over-budget responses fail explicitly without repeating actions on replay', async () => {
  const workflow = [start('x'), step('action', 'Large', '', { kind: 'http', url: 'https://a.example/', retries: '2', onError: 'continue' }), step('action', 'Small', '', { kind: 'http', url: 'https://a.example/' }), step('approval', 'Review', 'Approve?')];
  let calls = 0;
  const act = () => (++calls === 1 ? { ok: true, output: 'x'.repeat(256000) } : { ok: true, output: 'small' });
  const waiting = await Runner.runAsync(workflow, 'x', {}, act);
  assert.equal(waiting.status, 'Waiting');
  assert.match(waiting.trace[1].output, /256,000-character run limit.*may already have been performed/);
  assert.equal(waiting.trace[1].attempts, 1);
  assert.equal(waiting.trace[2].output, 'small');
  const resumed = await Runner.runAsync(workflow, 'x', { journal: [...waiting.journal, { ok: true, approved: true, note: '' }] }, act);
  assert.equal(resumed.status, 'Completed');
  assert.equal(resumed.trace[1].output, waiting.trace[1].output);
  assert.equal(calls, 2);
});

test('action responses use the exact serialized budget even without approval steps', async () => {
  const workflow = [start('x'), step('action', 'First', '', { kind: 'http', url: 'https://a.example/' }), step('action', 'Second', '', { kind: 'http', url: 'https://a.example/' })];
  const response = { ok: true, output: '', fields: { data: '' } };
  response.fields.data = 'x'.repeat(256000 - JSON.stringify(response).length);
  let calls = 0;
  const result = await Runner.runAsync(workflow, 'x', {}, () => (++calls === 1 ? response : { ok: true, output: 'sent' }));
  assert.equal(JSON.stringify(response).length, 256000);
  assert.equal(result.trace[1].status, 'Done');
  assert.equal(result.status, 'Failed');
  assert.match(result.failure.message, /256,000-character run limit/);
  assert.equal(calls, 2);
});

test('waiting-run journals stay within the aggregate action-response limit', async () => {
  const workflow = [start('x'), ...Array.from({ length: 990 }, (_, index) => step('action', `Build ${index}`, '', { kind: 'http', url: 'https://a.example/', retries: '1', onError: 'continue' })), step('approval', 'Review', 'Approve?')];
  let calls = 0;
  const act = async () => { calls++; return { ok: true, output: '', fields: { data: 'x'.repeat(100000) } }; };
  const waiting = await Runner.runAsync(workflow, undefined, {}, act);
  assert.equal(waiting.status, 'Waiting');
  assert.ok(JSON.stringify(waiting.journal).length <= 256000 + 990 * 16);
  const resumed = await Runner.runAsync(workflow, undefined, { journal: [...waiting.journal, { ok: true, approved: true, note: '' }] }, act);
  assert.equal(resumed.status, 'Completed');
  assert.equal(calls, 990, 'resuming reuses the bounded responses instead of repeating actions');
});

test('a preview does not list values again that it saved before an approval', () => {
  const workflow = [start('old'), step('memory', 'Before', 'early'), step('approval', 'Review', 'Approve?'), step('memory', 'After', 'late')];
  const waiting = Runner.runSteps(workflow, undefined, { approvals: 'ask' });
  assert.deepEqual(waiting.remembered, [{ key: 'early', value: 'old' }]);
  const resumed = Runner.runSteps(workflow, undefined, { approvals: 'ask', journal: [...waiting.journal, { ok: true, approved: true }] });
  assert.deepEqual(resumed.remembered, [{ key: 'late', value: 'old' }]);
});

test('a resumed server run excludes replayed memory writes but keeps its original memory for output', async () => {
  const workflow = [start('old'), step('memory', 'Before', 'early'), step('approval', 'Review', 'Approve?'), step('action', 'Show', '{{memory.state}}')];
  const memory = [{ key: 'state', value: 'snapshot', at: 'original' }];
  const waiting = await Runner.runAsync(workflow, undefined, { memory, at: 'run' }, () => ({ ok: true }));
  assert.deepEqual(waiting.remembered, [{ key: 'early', value: 'old' }]);
  const resumed = await Runner.runAsync(workflow, undefined, {
    journal: [...waiting.journal, { ok: true, approved: true }],
    memory,
    at: 'run',
    rememberAfter: waiting.journal.length,
  }, () => ({ ok: true }));
  assert.deepEqual(resumed.remembered, []);
  assert.equal(resumed.trace[3].output, 'snapshot: old');
  assert.deepEqual(resumed.memory, [{ key: 'early', value: 'old', at: 'run' }, { key: 'state', value: 'snapshot', at: 'original' }]);
});

test('sub-workflows return their output', () => {
  const helper = { name: 'Helper', steps: [start(), step('action', 'Inner', 'inner'), step('memory', 'Keep', 'key')] };
  const workflow = [start('x'), step('workflow', 'Call', 'helper', { input: '<{{feedback}}>' }), step('action', 'End', 'end')];
  const result = Runner.runSteps(workflow, undefined, { workflows: [helper] });
  assert.equal(result.output, 'end: inner: <x>');
  assert.deepEqual(result.trace[1].children.map(item => item.name), ['Start', 'Inner', 'Keep']);
  assert.equal(result.memory[0].value, 'inner: <x>');
  assert.match(Runner.runSteps(workflow, undefined, {}).failure.message, /no workflow named “helper”/);
  const endless = { name: 'Helper', steps: workflow };
  assert.match(Runner.runSteps(workflow, undefined, { workflows: [endless] }).failure.message, /levels deep/);
});

test('a failed sub-workflow does not repeat earlier successful actions', async () => {
  const helper = { name: 'Helper', steps: [
    start(),
    step('action', 'Order', '', { kind: 'http', url: 'https://a.example/order' }),
    step('action', 'Notify', '', { kind: 'http', url: 'https://a.example/notify', retries: '1' }),
  ] };
  const workflow = [start('x'), step('workflow', 'Call', 'Helper', { retries: '2' })];
  const calls = [];
  const result = await Runner.runAsync(workflow, undefined, { workflows: [helper] }, effect => {
    if (effect.type === 'wait') return { ok: true };
    calls.push(effect.url);
    return effect.url.endsWith('/order') ? { ok: true, output: 'ordered' } : { ok: false, error: 'temporary failure', retry: true };
  });
  assert.equal(result.status, 'Failed');
  assert.deepEqual(calls, ['https://a.example/order', 'https://a.example/notify', 'https://a.example/notify']);
});

test('the debugger pauses inside branches and loops', () => {
  const workflow = [start('a\nb'), step('loop', 'Each'), step('action', 'Row', '{{item}}'), step('merge', 'Merge')];
  const full = Runner.executedSteps(Runner.runSteps(workflow));
  assert.deepEqual(full.map(item => item.name), ['Start', 'Each', 'Row', 'Row', 'Merge']);
  const first = Runner.nextPause(full, -1, ['Row']);
  assert.equal(first, 2);
  const paused = Runner.runSteps(workflow, undefined, { limit: first });
  assert.equal(paused.trace[paused.paused].name, 'Row');
  assert.equal(paused.variables.item, 'a');
  assert.equal(Runner.nextPause(full, first, ['Row']), 3);
  assert.equal(Runner.runSteps(workflow, undefined, { limit: 3 }).variables.item, 'b');
});
