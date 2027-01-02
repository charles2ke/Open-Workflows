const test = require('node:test');
const assert = require('node:assert/strict');
const Schema = require('../schema');
const Runner = require('../runner');
const Templates = require('../templates');

const step = (type, name, config = '', settings = {}) => ({ id: `${type}-${name}`, type, name, description: '', config, ...settings });
const branching = () => [
  step('trigger', 'Start', 'hello'),
  step('condition', 'Check', '', { operator: 'contains', right: 'x', otherwise: 'branch' }),
  step('action', 'Yes', 'yes'),
  step('else', 'Otherwise'),
  step('loop', 'Each'),
  step('action', 'No', '{{item}}'),
  step('merge', 'End loop'),
  step('merge', 'End check'),
  step('error', 'On error'),
  step('action', 'Report', '{{error.message}}'),
];
// An address that contains a user name and password.
const withLogin = Object.assign(new URL('https://example.com/'), { username: 'user', password: 'word' }).href;
const messages = (steps, options) => Schema.problems(steps, options).map(problem => problem.message);

test('finds blocks, depth and the error path', () => {
  const layout = Schema.structure(branching());
  assert.deepEqual(layout.depth, [0, 0, 1, 0, 1, 2, 1, 0, 0, 1]);
  assert.deepEqual([...layout.blocks], [[1, { otherwise: 3, end: 7 }], [4, { otherwise: null, end: 6 }]]);
  assert.equal(layout.errorAt, 8);
  assert.deepEqual(layout.problems, []);
  const names = Schema.removeStep(branching(), 1).map(item => item.name);
  assert.deepEqual(names, ['Start', 'Yes', 'Each', 'No', 'End loop', 'On error', 'Report']);
  assert.equal(Schema.endOf(branching()), 8);
});

test('removing an error path removes its handler rather than running it unconditionally', () => {
  const steps = branching();
  const withoutHandler = Schema.removeStep(steps, 8);
  assert.deepEqual(withoutHandler.map(item => item.name), steps.slice(0, 8).map(item => item.name));
  assert.equal(Schema.structure(withoutHandler).errorAt, -1);
});

test('keeps Otherwise and Merge inside blocks on the error path', () => {
  const steps = [
    step('trigger', 'Start'),
    step('error', 'On error'),
    step('condition', 'Check', '', { otherwise: 'branch' }),
    step('action', 'Yes'),
    step('else', 'Otherwise'),
    step('action', 'No'),
    step('merge', 'End check'),
  ];
  assert.deepEqual(Schema.structure(steps).depth, [0, 0, 1, 2, 1, 2, 1]);
});

test('reports what must be fixed', () => {
  assert.deepEqual(messages(branching()), []);
  assert.match(messages([step('action', 'A')])[0], /must be a trigger/);
  const start = step('trigger', 'Start');
  for (const [steps, message] of [
    [[step('merge', 'M')], /nothing|no branch or loop/],
    [[step('else', 'E')], /Otherwise belongs/],
    [[step('loop', 'L')], /needs a Merge/],
    [[step('loop', 'L'), step('else', 'E'), step('merge', 'M')], /Otherwise belongs/],
    [[step('error', 'E'), step('error', 'F')], /only one error path/],
    [[step('code', 'C', 'return (')], /Unexpected/],
    [[step('action', 'A', '{{missing}}')], /does not match a step or variable/],
    [[step('action', 'A', '', { kind: 'http', url: 'https://{{feedback}}/x' })], /Enter an address/],
    [[step('action', 'A', '', { kind: 'http', url: withLogin })], /Enter an address/],
    [[step('action', 'A', '', { kind: 'slack' })], /credential/],
    [[step('condition', 'C', '', { operator: 'matches', right: '(' })], /pattern is not valid/],
    [[step('action', 'A', '', { saveAs: 'feedback' })], /cannot be a variable name/],
    [[step('action', 'A', '', { kind: 'http', url: 'https://a.example', retries: '9' })], /Retries must be/],
  ]) assert.ok(messages([start, ...steps]).some(item => message.test(item)), `${message}: ${messages([start, ...steps])}`);
  assert.match(messages([{ ...start, start: 'schedule', cron: '61 * * * *' }])[0], /not a valid minute/);
  assert.match(messages([start, step('workflow', 'W', 'Other')], { workflows: [] })[0], /no workflow named/);
});

test('rejects saved variables that shadow step references', () => {
  const steps = [
    step('trigger', 'Start'),
    step('action', 'Fetch', '', { saveAs: 'fetch' }),
    step('action', 'Use result', '{{fetch.status_code}}'),
  ];
  assert.ok(messages(steps).some(message => /fetch.*matches a step reference/.test(message)));
});

test('unclosed references with long whitespace are scanned quickly', () => {
  const start = Date.now();
  const texts = [`{{${' '.repeat(20000)}`, `${'{{'.repeat(10000)}${' '.repeat(20000)}`];
  for (const text of texts) assert.deepEqual(messages([step('trigger', 'Start'), step('action', 'Long input', text)]), []);
  assert.ok(Date.now() - start < 1000);
});

test('references with surrounding whitespace still resolve in the runner', () => {
  const result = Runner.runSteps([step('trigger', 'Start'), step('action', 'Use feedback', '{{  feedback  }}')], 'hello');
  assert.equal(result.trace.at(-1).output, 'hello: hello');
});

test('gives every step its own reference name', () => {
  assert.deepEqual(Schema.slugs([{ name: 'Summarize feedback' }, { name: 'Summarize  feedback!' }, { name: 'Output' }, { name: 'Prüfen' }, { name: '…' }]), ['summarize_feedback', 'summarize_feedback_2', 'output_2', 'prüfen', 'step']);
});

test('an exported workflow gives the same result after import', () => {
  const library = [{ name: 'Helper', steps: [step('trigger', 'In'), step('action', 'Out', 'helped')] }, { name: 'Unrelated', steps: [step('trigger', 'In')] }];
  const workflow = { name: 'Main', tags: ['a'], steps: [...branching().slice(0, 8), step('workflow', 'Call', 'helper')], runs: [{ output: 'secret run' }], memory: [{ key: 'secret memory' }] };
  const file = JSON.stringify(Schema.exportWorkflow(workflow, library));
  assert.doesNotMatch(file, /secret/);
  const imported = Schema.importWorkflow(file);
  assert.deepEqual(imported.workflows.map(item => item.name), ['Helper']);
  assert.deepEqual(imported.tags, ['a']);
  for (const input of ['a\nb', 'xyz']) {
    const outputs = result => result.trace.map(item => [item.name, item.status, item.output]);
    assert.deepEqual(outputs(Runner.runSteps(imported.steps, input, { workflows: imported.workflows })), outputs(Runner.runSteps(workflow.steps, input, { workflows: library })));
  }
  assert.deepEqual(Schema.exportWorkflow(imported, imported.workflows), JSON.parse(file));
});

test('exports only applicable action settings, including in sub-workflows', () => {
  const hidden = { url: 'https://example.com/hidden-token', body: 'hidden body', method: 'PUT', to: 'hidden recipient', subject: 'hidden subject', message: 'hidden message', credential: 'hidden credential', sample: 'hidden sample', preview: 'fail', retries: '2', retryDelay: '3' };
  const local = step('action', 'Local', 'visible output', { ...hidden, saveAs: 'local_result', onError: 'continue' });
  const http = step('action', 'HTTP', 'hidden config', { ...hidden, kind: 'http', url: 'https://example.com/active', body: 'active body', credential: 'active credential', sample: 'active sample', preview: 'fail_once' });
  const email = step('action', 'Email', '', { ...hidden, kind: 'email', to: 'active recipient', subject: 'active subject', message: 'active message', credential: 'active credential', retries: '0' });
  const helper = { name: 'Helper', steps: [step('trigger', 'In'), local, http, email] };
  const exported = Schema.exportWorkflow({ name: 'Main', steps: [step('trigger', 'Start'), local, step('workflow', 'Call', 'Helper')] }, [helper]);
  const [exportedLocal, exportedHttp, exportedEmail] = exported.workflows[0].steps.slice(1);
  assert.deepEqual(exported.steps[1], { type: 'action', name: 'Local', description: '', config: 'visible output', saveAs: 'local_result', onError: 'continue' });
  assert.deepEqual(exportedLocal, exported.steps[1]);
  assert.deepEqual(exportedHttp, { type: 'action', name: 'HTTP', description: '', config: '', kind: 'http', method: 'PUT', url: 'https://example.com/active', body: 'active body', credential: 'active credential', sample: 'active sample', preview: 'fail_once', retries: '2', retryDelay: '3' });
  assert.deepEqual(exportedEmail, { type: 'action', name: 'Email', description: '', config: '', kind: 'email', to: 'active recipient', subject: 'active subject', message: 'active message', credential: 'active credential', preview: 'fail', retries: '0' });
  assert.doesNotMatch(JSON.stringify(exported), /hidden/);
  const imported = Schema.importWorkflow(exported);
  assert.deepEqual(Schema.exportWorkflow(imported, imported.workflows), exported);
  const outputs = result => result.trace.map(item => [item.status, item.output]);
  assert.deepEqual(outputs(Runner.runSteps(imported.steps, 'input', { workflows: imported.workflows })), outputs(Runner.runSteps([{ ...step('trigger', 'Start') }, local, step('workflow', 'Call', 'Helper')], 'input', { workflows: [helper] })));
});

test('preserves legacy import and export settings', () => {
  const workflow = {
    name: 'Main',
    steps: [
      step('trigger', 'Manual', '', { cron: '0 9 * * *' }),
      step('condition', 'Check', '', { operator: 'empty', right: 'stale comparison' }),
      step('action', 'Local', 'visible', { retries: '2', retryDelay: '3' }),
      step('workflow', 'Call', 'Helper', { retries: '2', retryDelay: '3' }),
    ],
  };
  const exported = Schema.exportWorkflow(workflow);
  assert.deepEqual(exported.steps.map(item => Object.keys(item)), [
    ['type', 'name', 'description', 'config', 'cron'],
    ['type', 'name', 'description', 'config', 'operator', 'right'],
    ['type', 'name', 'description', 'config'],
    ['type', 'name', 'description', 'config', 'retries', 'retryDelay'],
  ]);
  const imported = Schema.importWorkflow({
    ...exported,
    steps: exported.steps.map((item, index) => index === 2 ? { ...item, retries: '2', retryDelay: '3' } : item),
  });
  assert.equal(imported.steps[0].cron, '0 9 * * *');
  assert.equal(imported.steps[1].right, 'stale comparison');
  assert.equal(imported.steps[2].retries, '2');
  assert.equal(imported.steps[3].retries, '2');
});

test('checks references only in templates used by a step', () => {
  const steps = [
    step('trigger', 'Start'),
    step('condition', 'Check', '', { operator: 'empty', right: '{{missing}}' }),
    step('condition', 'Legacy', '', { operator: 'unknown', right: '{{missing}}' }),
    step('action', 'Slack', '', { kind: 'slack', credential: 'workspace', message: '{{feedback}}', url: '{{missing}}', body: '{{missing}}', to: '{{missing}}', subject: '{{missing}}' }),
    step('action', 'GET', '', { kind: 'http', method: 'GET', url: 'https://example.com', body: '{{missing}}', message: '{{missing}}' }),
  ];
  assert.deepEqual(messages(steps), ['{{missing}} does not match a step or variable']);
});

test('sub-workflows do not expose retry settings', () => {
  const call = step('workflow', 'Call', 'Helper', { retries: '5', retryDelay: '300' });
  assert.equal(Schema.fieldsOf(call).some(field => field.key === 'retries'), false);
  assert.equal(Schema.fieldsOf(call).some(field => field.key === 'retryDelay'), false);
});

test('exports no more sub-workflows than import accepts', () => {
  const dependencies = count => Array.from({ length: count }, (_, index) => ({
    name: `Helper ${index}`,
    steps: [step('trigger', 'In')],
  }));
  const calls = items => items.map(item => step('workflow', `Call ${item.name}`, item.name));
  const maximum = dependencies(20);
  maximum[0].steps.push(...calls([maximum[19]]));
  const data = Schema.exportWorkflow({ name: 'Main', steps: [step('trigger', 'Start'), ...calls(maximum.slice(0, 19)), ...calls([maximum[0]])] }, maximum);
  assert.equal(data.workflows.length, 20);
  assert.equal(Schema.importWorkflow(data).workflows.length, 20);
  const tooMany = dependencies(21);
  tooMany[0].steps.push(...calls([tooMany[20]]));
  assert.throws(
    () => Schema.exportWorkflow({ name: 'Main', steps: [step('trigger', 'Start'), ...calls(tooMany.slice(0, 20))] }, tooMany),
    /up to 20 sub-workflows.*indirect calls/,
  );
});

test('exports reject workflows beyond the import limits', () => {
  const start = step('trigger', 'Start');
  assert.throws(() => Schema.exportWorkflow({ name: 'Main', steps: Array(501).fill(start) }), /more than 500 steps/);
  const helper = { name: 'Helper', steps: Array(501).fill(start) };
  assert.throws(() => Schema.exportWorkflow({ name: 'Main', steps: [start, step('workflow', 'Call', 'Helper')] }, [helper]), /more than 500 steps/);
  assert.throws(() => Schema.exportWorkflow({ name: 'Main', steps: [start, step('action', 'Long', 'x'.repeat(100001))] }), /too much text/);
  const many = { name: 'Main', steps: [start, ...Array.from({ length: 499 }, (_, i) => step('action', `Long ${i}`, 'x'.repeat(3901)))] };
  const serializedData = { format: 'open-workflows', version: 1, name: many.name, tags: [], steps: many.steps.map(Schema.exportStep), workflows: [] };
  assert.ok(JSON.stringify(serializedData).length <= Schema.MAX_FILE);
  assert.ok(JSON.stringify(serializedData, null, 2).length > Schema.MAX_FILE);
  assert.throws(() => Schema.exportWorkflow(many), /too large/);
  assert.throws(() => Schema.exportWorkflow({
    name: 'Main',
    steps: [start, step('action', 'HTTP', '', { kind: 'http', url: 'https://example.com', method: 'TRACE' })],
  }), /unknown method/);
});

test('rejects malformed files', () => {
  const good = () => Schema.exportWorkflow({ name: 'W', steps: [step('trigger', 'T')] });
  const change = edit => { const data = good(); edit(data); return JSON.stringify(data); };
  for (const [file, message] of [
    ['{', /not valid JSON/],
    ['[]', /not an Open Workflows file/],
    ['{"steps":[]}', /not an Open Workflows file/],
    [change(data => { data.version = 2; }), /different version/],
    [change(data => { data.name = ''; }), /no name/],
    [change(data => { data.steps = []; }), /no steps/],
    [change(data => { data.steps = Array(501).fill(data.steps[0]); }), /more than 500/],
    [change(data => { data.extra = 'x'.repeat(Schema.MAX_FILE); }), /too large/],
    [change(data => { data.workflows = Array(21).fill({ name: 'Helper', steps: data.steps }); }), /invalid list of workflows/],
    [change(data => { data.steps[0].type = 'shell'; }), /unknown type/],
    [change(data => { data.steps[0].type = '__proto__'; }), /unknown type/],
    [change(data => { data.steps[0].start = 'boot'; }), /unknown start/],
    [change(data => { data.steps[0].config = { a: 1 }; }), /invalid config/],
    [change(data => { data.workflows = [null]; }), /not a workflow/],
    [change(data => { data.steps.push({ type: 'action', kind: 'http', url: withLogin }); }), /user name or password/],
    ['x'.repeat(Schema.MAX_FILE + 1), /too large/],
  ]) assert.throws(() => Schema.importWorkflow(file), message);
  const extra = Schema.importWorkflow(change(data => { data.steps[0].token = 'x'; data.steps[0].id = 'dup'; }));
  assert.equal(extra.steps[0].token, undefined);
  assert.notEqual(extra.steps[0].id, 'dup');
});

test('importing never replaces a workflow with the same name', () => {
  const imported = Schema.importWorkflow(Schema.exportWorkflow({ name: 'Main', steps: [step('trigger', 'T'), step('workflow', 'Call', 'Helper')] }, [{ name: 'Helper', steps: [step('trigger', 'New')] }]));
  const existing = [{ name: 'main', steps: [] }, { name: 'Helper', steps: [step('trigger', 'Old')] }];
  const result = Schema.mergeImport(imported, existing);
  assert.equal(result.workflow.name, 'Main (2)');
  assert.deepEqual(result.added.map(item => item.name), ['Helper (2)']);
  assert.equal(result.workflow.steps[1].config, 'Helper (2)');
  const same = Schema.mergeImport(imported, [{ name: 'Helper', steps: [step('trigger', 'New')] }]);
  assert.deepEqual(same.added, []);
});

test('share links hold the whole workflow', () => {
  const data = Schema.exportWorkflow({ name: 'Prüfung ✓ 日本', steps: [step('trigger', 'T', '🙂'.repeat(5000))] });
  const link = Schema.encodeShare(data);
  assert.match(link, /^#workflow=[\w-]+$/);
  assert.deepEqual(JSON.parse(Schema.decodeShare(link)), data);
  assert.equal(Schema.decodeShare('#other'), null);
  assert.throws(() => Schema.decodeShare('#workflow=%%%'), /incomplete or damaged/);
});

test('every template is valid and finishes in a preview', () => {
  assert.ok(Templates.length >= 3);
  for (const template of Templates) {
    const imported = Schema.importWorkflow({ format: 'open-workflows', version: 1, ...template });
    assert.deepEqual(Schema.problems(imported.steps, { workflows: imported.workflows }), [], template.name);
    const result = Runner.runSteps(imported.steps, undefined, { workflows: imported.workflows });
    assert.equal(result.status, 'Completed', `${template.name}: ${result.failure?.message}`);
  }
});

test('importing accepts the shown name of a default option', () => {
  const file = { format: 'open-workflows', version: 1, name: 'Post', steps: [{ type: 'action', name: 'Send', description: '', config: '', kind: 'http', url: 'https://example.com', method: 'POST' }] };
  assert.equal(Schema.importWorkflow(file).steps[0].method, '');
  file.steps[0].method = 'TRACE';
  assert.throws(() => Schema.importWorkflow(file), /unknown method/);
});

test('an imported workflow is reused only when everything it calls is the same', () => {
  const calls = name => [step('trigger', 'In'), step('workflow', 'Call', name)];
  const imported = { name: 'Main', tags: [], steps: calls('Middle'), workflows: [{ name: 'Middle', tags: [], steps: calls('Leaf') }, { name: 'Leaf', tags: [], steps: [step('trigger', 'New')] }] };
  const existing = [{ name: 'Middle', steps: calls('Leaf') }, { name: 'Leaf', steps: [step('trigger', 'Old')] }];
  const { workflow, added } = Schema.mergeImport(imported, existing);
  assert.equal(workflow.steps[1].config, 'Middle (2)');
  assert.deepEqual(added.map(item => item.name), ['Middle (2)', 'Leaf (2)']);
  assert.equal(added[0].steps[1].config, 'Leaf (2)');
  assert.deepEqual(Schema.mergeImport(imported, imported.workflows).added, []);
});

test('renaming the main import remaps self-calls and calls back from helpers', () => {
  const calls = name => [step('trigger', 'In'), step('workflow', 'Call', name)];
  const imported = {
    name: 'Main',
    tags: [],
    steps: calls('Middle'),
    workflows: [
      { name: 'Middle', tags: [], steps: calls('Leaf') },
      { name: 'Leaf', tags: [], steps: calls('Main') }
    ]
  };
  const existing = [
    { name: 'Main', steps: [step('trigger', 'Existing')] },
    { name: 'Middle', steps: calls('Leaf') },
    { name: 'Leaf', steps: calls('Main') }
  ];
  const { workflow, added } = Schema.mergeImport(imported, existing);
  assert.equal(workflow.name, 'Main (2)');
  assert.equal(workflow.steps[1].config, 'Middle (2)');
  assert.deepEqual(added.map(item => item.name), ['Middle (2)', 'Leaf (2)']);
  assert.equal(added[0].steps[1].config, 'Leaf (2)');
  assert.equal(added[1].steps[1].config, 'Main (2)');
});

test('renaming a main workflow remaps a direct self-call', () => {
  const imported = {
    name: 'Main',
    tags: [],
    steps: [step('trigger', 'In'), step('workflow', 'Again', 'Main')],
    workflows: []
  };
  const { workflow, added } = Schema.mergeImport(imported, [{ name: 'Main', steps: [step('trigger', 'Existing')] }]);
  assert.equal(workflow.name, 'Main (2)');
  assert.equal(workflow.steps[1].config, 'Main (2)');
  assert.deepEqual(added, []);
});

test('a same-named included workflow remains the target of calls', () => {
  const helper = { name: 'Main', steps: [step('trigger', 'Helper')] };
  const imported = { name: 'Main', tags: [], steps: [step('trigger', 'In'), step('workflow', 'Call', 'Main')], workflows: [helper] };
  const added = Schema.mergeImport(imported, []);
  assert.equal(added.workflow.name, 'Main');
  assert.equal(added.added[0].name, 'Main (2)');
  assert.equal(added.workflow.steps[1].config, 'Main (2)');
  const reused = Schema.mergeImport(imported, [helper]);
  assert.equal(reused.workflow.name, 'Main (2)');
  assert.equal(reused.workflow.steps[1].config, 'Main');
  assert.deepEqual(reused.added, []);
});
