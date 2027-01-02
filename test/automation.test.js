const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { createServer } = require('../server');
const { createAutomation, fromEnvironment } = require('../automation');
const Integrations = require('../integrations');
const Schema = require('../schema');

// Values made for these tests only.
const token = 'test-'.repeat(5);
const credentialsKey = 'key-'.repeat(6);
const quiet = { error() {} };
const step = (type, name, config = '', settings = {}) => ({ type, name, description: '', config, ...settings });
const file = (name, steps, workflows = []) => ({ format: 'open-workflows', version: 1, name, steps, workflows });

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
function mockApi(answer) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body });
      const [status, text, headers = {}] = answer(requests.length, requests.at(-1));
      response.writeHead(status, headers).end(text);
    });
  });
  return { server, requests };
}

async function withAutomation(run, settings = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-workflows-'));
  const clock = { now: new Date('2026-12-29T08:59:30Z') };
  const create = extra => createAutomation({ dataDir, token, credentialsKey, allowPrivate: true, now: () => clock.now, log: quiet, ...settings, ...extra });
  let automation = create();
  let server = createServer({ automation });
  let port = await listen(server);
  const call = async (method, pathname, body, headers = { Authorization: ['Bearer', token].join(' ') }) => {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: response.status, headers: response.headers, body: response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text() };
  };
  const finished = async (id, status) => {
    for (let n = 0; n < 200; n++) {
      const { body } = await call('GET', `/api/runs/${id}`);
      if (status ? body.status === status : !['Queued', 'Running'].includes(body.status)) return body;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('The run did not finish');
  };
  const restart = async extra => {
    await Promise.all([server.shutdown(1000), automation.stop(50)]);
    automation = create(extra);
    server = createServer({ automation });
    port = await listen(server);
  };
  try {
    await run({ call, finished, restart, clock, dataDir, automation: () => automation, tick: () => automation.tick() });
  } finally {
    await Promise.all([server.shutdown(1000), automation.stop(50)]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('a webhook run retries, uses the error path and is recorded with step input and output', async () => {
  const api = mockApi(count => (count <= 2 ? [500, 'broken'] : count === 3 ? [200, '{"ok":true}'] : [503, 'down']));
  const port = await listen(api.server);
  try {
    await withAutomation(async ({ call, finished }) => {
      const steps = [
        step('trigger', 'Order', 'sample', { start: 'webhook' }),
        step('action', 'Send', '', { kind: 'http', url: `http://127.0.0.1:${port}/orders/{{feedback.id}}`, body: '{"name":"{{feedback.name}}"}', retries: '2', retryDelay: '0' }),
        step('action', 'Confirm', 'Sent {{send.output.ok}} {{send.status_code}}'),
        step('error', 'On error'),
        step('action', 'Report', '{{error.step}} failed: {{error.message}}'),
      ];
      const published = (await call('PUT', '/api/workflows/orders', file('Orders', steps))).body;
      assert.match(published.hook, /^hooks\/[\w-]{32}$/);
      const started = await call('POST', `/${published.hook}`, '{"id":7,"name":"A \\"B\\""}', {});
      assert.equal(started.status, 202);
      const good = await finished(started.body.run);
      assert.equal(good.status, 'Completed');
      assert.equal(good.trigger, 'webhook');
      assert.equal(good.trace[1].attempts, 3);
      assert.equal(good.trace[1].output, '{"ok":true}');
      assert.match(good.trace[2].output, /^Sent true 200/);
      assert.equal(api.requests[0].url, '/orders/7');
      assert.deepEqual(JSON.parse(api.requests[2].body), { name: 'A "B"' });

      const failing = await finished((await call('POST', `/${published.hook}`, '{"id":8}', {})).body.run);
      assert.equal(failing.status, 'Error handled');
      assert.equal(failing.trace[1].attempts, 3);
      assert.equal(failing.trace[1].input, '{"id":8}');
      assert.match(failing.trace.at(-1).output, /^Send failed: The server answered 503: down/);
      assert.equal(failing.snapshot, undefined);
      const { body: runs } = await call('GET', '/api/runs');
      assert.equal(runs.length, 2);

      assert.equal((await call('POST', '/hooks/unknown', 'x', {})).status, 404);
      assert.equal((await call('GET', `/${published.hook}`, undefined, {})).status, 405);
      assert.equal((await call('POST', `/${published.hook}`, 'x'.repeat(100001), {})).status, 413);
      const again = (await call('PUT', '/api/workflows/orders', file('Orders', steps))).body;
      assert.equal(again.hook, published.hook, 'publishing again keeps the address');
      assert.equal((await call('DELETE', '/api/workflows/orders')).status, 200);
      assert.equal((await call('POST', `/${published.hook}`, 'x', {})).status, 404);
    });
  } finally { api.server.close(); }
});

test('a webhook upload finishing after unpublish does not start the workflow', () => withAutomation(async ({ call, automation }) => {
  const published = (await call('PUT', '/api/workflows/orders', file('Orders', [
    step('trigger', 'Order', 'sample', { start: 'webhook' }),
    step('action', 'Send', 'sent'),
  ]))).body;
  const request = new EventEmitter();
  request.method = 'POST';
  request.headers = {};
  const response = new Promise(resolve => automation().handle(request, `/${published.hook}`, (status, body, headers) => resolve([status, body, headers])));
  request.emit('data', Buffer.from('order'));
  assert.equal((await call('DELETE', '/api/workflows/orders')).status, 200);
  request.emit('end');
  assert.deepEqual(await response, [404, { error: 'Not found' }, {}]);
  assert.deepEqual((await call('GET', '/api/runs')).body, []);
}));

test('scheduled workflows run when due and remember values between runs', () => withAutomation(async ({ call, finished, clock, tick, restart }) => {
  const steps = [step('trigger', 'Morning', 'hello', { start: 'schedule', cron: '0 9 * * *' }), step('action', 'Show', 'Before: {{memory.last}}'), step('memory', 'Keep', 'last')];
  const published = (await call('PUT', '/api/workflows/digest', file('Digest', steps))).body;
  assert.equal(published.nextRun, '2026-12-29T09:00:00.000Z');
  tick();
  assert.deepEqual((await call('GET', '/api/runs')).body, []);
  clock.now = new Date('2026-12-29T09:00:00Z');
  tick();
  tick();
  let { body: runs } = await call('GET', '/api/runs');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].trigger, 'schedule');
  assert.equal((await finished(runs[0].id)).trace[1].output, 'Before: : hello');
  await restart();
  clock.now = new Date('2026-12-30T09:00:10Z');
  tick();
  ({ body: runs } = await call('GET', '/api/runs'));
  assert.equal(runs.length, 2);
  assert.equal((await finished(runs[0].id)).trace[1].output, 'Before: Before: : hello: hello');
}));

test('a scheduled workflow does not start another run while awaiting approval', () => withAutomation(async ({ call, finished, clock, tick }) => {
  const steps = [step('trigger', 'Morning', 'hello', { start: 'schedule', cron: '0 9 * * *' }), step('approval', 'Review', 'Continue?')];
  await call('PUT', '/api/workflows/digest', file('Digest', steps));
  clock.now = new Date('2026-12-29T09:00:00Z');
  tick();
  const runs = (await call('GET', '/api/runs')).body;
  assert.equal(runs.length, 1);
  assert.equal((await finished(runs[0].id)).status, 'Waiting');
  clock.now = new Date('2026-12-30T09:00:00Z');
  tick();
  assert.equal((await call('GET', '/api/runs')).body.length, 1);
}));

test('an approval waits, survives a restart and continues once', async () => {
  const api = mockApi(() => [200, 'built']);
  const port = await listen(api.server);
  try {
    await withAutomation(async ({ call, finished, restart }) => {
      const steps = [step('trigger', 'Start', 'v1'), step('action', 'Build', '', { kind: 'http', url: `http://127.0.0.1:${port}/` }), step('approval', 'Review', 'Ship {{feedback}}?'), step('action', 'Ship', 'Shipped')];
      await call('PUT', '/api/workflows/ship', file('Ship', steps));
      const { body: { run } } = await call('POST', '/api/workflows/ship/run', { input: 'v2' });
      const waiting = await finished(run);
      assert.deepEqual([waiting.status, waiting.waiting.message], ['Waiting', 'Ship v2?']);
      await restart();
      assert.equal((await call('GET', `/api/runs/${run}`)).body.waiting.occurrenceId, waiting.waiting.occurrenceId);
      assert.equal((await call('POST', `/api/runs/${run}/decision`, { approved: 'yes', occurrenceId: waiting.waiting.occurrenceId })).status, 400);
      const answers = await Promise.all([call('POST', `/api/runs/${run}/decision`, { approved: true, note: 'go', occurrenceId: waiting.waiting.occurrenceId }), call('POST', `/api/runs/${run}/decision`, { approved: true, occurrenceId: waiting.waiting.occurrenceId })]);
      assert.deepEqual(answers.map(answer => answer.status).sort(), [202, 409]);
      const done = await finished(run, 'Completed');
      assert.equal(done.output, 'Shipped: built');
      assert.equal(api.requests.length, 1, 'earlier actions are not repeated');
    });
  } finally { api.server.close(); }
});

test('approving an older server run preserves memory from a newer completed run', () => withAutomation(async ({ call, finished, dataDir }) => {
  await call('PUT', '/api/workflows/memory-order', file('Memory order', [
    step('trigger', 'Start', 'x'), step('memory', 'Remember', 'key'), step('approval', 'Review', 'Continue?'),
  ]));
  const older = (await call('POST', '/api/workflows/memory-order/run', { input: 'old' })).body.run;
  const olderWaiting = await finished(older, 'Waiting');
  const newer = (await call('POST', '/api/workflows/memory-order/run', { input: 'new' })).body.run;
  const newerWaiting = await finished(newer, 'Waiting');
  await call('POST', `/api/runs/${newer}/decision`, { approved: true, occurrenceId: newerWaiting.waiting.occurrenceId });
  assert.equal((await finished(newer)).status, 'Completed');
  await call('POST', `/api/runs/${older}/decision`, { approved: true, occurrenceId: olderWaiting.waiting.occurrenceId });
  assert.equal((await finished(older)).status, 'Completed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8'))[0].memory[0].value, 'new');
}));

test('waiting runs checkpoint memory across approvals and do not replay stale writes after restart', () => withAutomation(async ({ call, finished, restart, dataDir }) => {
  const steps = [
    step('trigger', 'Start', 'x'),
    step('memory', 'Remember', 'key'),
    step('approval', 'Review', 'Continue?'),
    step('action', 'Next', 'next'),
    step('memory', 'Remember next', 'key'),
    step('approval', 'Review again', 'Continue again?'),
    step('action', 'Show', '{{memory.key}}'),
  ];
  await call('PUT', '/api/workflows/memory-checkpoint', file('Memory checkpoint', steps));
  const first = (await call('POST', '/api/workflows/memory-checkpoint/run', { input: 'first' })).body.run;
  const firstWaiting = await finished(first, 'Waiting');
  const second = (await call('POST', '/api/workflows/memory-checkpoint/run', { input: 'second' })).body.run;
  const secondFirstWait = await finished(second, 'Waiting');
  await call('POST', `/api/runs/${second}/decision`, { approved: true, occurrenceId: secondFirstWait.waiting.occurrenceId });
  const secondWaiting = await finished(second, 'Waiting');
  await call('POST', `/api/runs/${first}/decision`, { approved: true, occurrenceId: firstWaiting.waiting.occurrenceId });
  const firstSecondWait = await finished(first, 'Waiting');
  const publishedFile = path.join(dataDir, 'workflows.json');
  assert.equal(JSON.parse(fs.readFileSync(publishedFile, 'utf8'))[0].memory[0].value, 'next: first');
  await restart();

  await call('POST', `/api/runs/${second}/decision`, { approved: true, occurrenceId: secondWaiting.waiting.occurrenceId });
  const secondResumed = await finished(second);
  assert.equal(secondResumed.trace[6].output, 'next: second: next: second', 'the resumed run keeps its original memory snapshot');
  assert.equal(JSON.parse(fs.readFileSync(publishedFile, 'utf8'))[0].memory[0].value, 'next: first', 'replayed writes do not replace a later checkpoint');
  await call('POST', `/api/runs/${first}/decision`, { approved: true, occurrenceId: firstSecondWait.waiting.occurrenceId });
  const firstResumed = await finished(first);
  assert.equal(firstResumed.trace[6].output, 'next: first: next: first');
  assert.equal(JSON.parse(fs.readFileSync(publishedFile, 'utf8'))[0].memory[0].value, 'next: first');
}));

test('legacy waiting runs do not overwrite newer memory when resumed', () => withAutomation(async ({ call, finished, restart, dataDir }) => {
  const steps = [
    step('trigger', 'Start', 'x'),
    step('memory', 'Remember', 'key'),
    step('approval', 'Review', 'Continue?'),
    step('action', 'Show', '{{memory.key}}'),
  ];
  await call('PUT', '/api/workflows/legacy-memory', file('Legacy memory', steps));
  const first = (await call('POST', '/api/workflows/legacy-memory/run', { input: 'first' })).body.run;
  const firstWaiting = await finished(first, 'Waiting');
  const second = (await call('POST', '/api/workflows/legacy-memory/run', { input: 'second' })).body.run;
  const secondWaiting = await finished(second, 'Waiting');
  await call('POST', `/api/runs/${second}/decision`, { approved: true, occurrenceId: secondWaiting.waiting.occurrenceId });
  await finished(second);

  const firstFile = path.join(dataDir, 'runs', `${first}.json`);
  const saved = JSON.parse(fs.readFileSync(firstFile, 'utf8'));
  delete saved.memoryCheckpoint;
  fs.writeFileSync(firstFile, JSON.stringify(saved));
  await restart();
  await call('POST', `/api/runs/${first}/decision`, { approved: true, occurrenceId: firstWaiting.waiting.occurrenceId });
  const resumed = await finished(first);
  assert.equal(resumed.trace[3].output, 'first: first');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8'))[0].memory[0].value, 'second');
}));

test('a decided run no longer exposes a waiting prompt while queued', async () => {
  let release;
  let started;
  const secondRequest = new Promise(resolve => { started = resolve; });
  let count = 0;
  const api = http.createServer((request, response) => {
    if (++count === 1) response.end('first');
    else { release = () => response.end('second'); started(); }
  });
  const port = await listen(api);
  try {
    await withAutomation(async ({ call, finished }) => {
      const steps = [step('trigger', 'Start', 'x'), step('action', 'Call', '', { kind: 'http', url: `http://127.0.0.1:${port}/` }), step('approval', 'Review', 'Approve?')];
      await call('PUT', '/api/workflows/w', file('W', steps));
      const first = (await call('POST', '/api/workflows/w/run', {})).body.run;
      const firstWaiting = await finished(first);
      assert.equal(firstWaiting.status, 'Waiting');
      const second = (await call('POST', '/api/workflows/w/run', {})).body.run;
      await finished(second, 'Running');
      await secondRequest;
      try {
        assert.equal((await call('POST', `/api/runs/${first}/decision`, { approved: true, occurrenceId: firstWaiting.waiting.occurrenceId })).status, 202);
        const queued = (await call('GET', `/api/runs/${first}`)).body;
        assert.equal(queued.status, 'Queued');
        assert.equal(queued.waiting, null);
        assert.equal((await call('GET', '/api/runs')).body.find(run => run.id === first).waiting, null);
      } finally { release(); }
    });
  } finally { release?.(); api.close(); }
});

test('decisions identify the displayed occurrence, including after legacy restart', () => withAutomation(async ({ call, finished, restart, dataDir }) => {
  const steps = [step('trigger', 'Start', 'x'), step('approval', 'First', 'Same?'), step('approval', 'Second', 'Same?'), step('action', 'Done', 'done')];
  await call('PUT', '/api/workflows/reviews', file('Reviews', steps));
  const id = (await call('POST', '/api/workflows/reviews/run', {})).body.run;
  const first = await finished(id, 'Waiting');
  const runFile = path.join(dataDir, 'runs', `${id}.json`);
  const legacy = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  delete legacy.waiting.occurrenceId;
  fs.writeFileSync(runFile, JSON.stringify(legacy));
  await restart();
  const migrated = (await call('GET', `/api/runs/${id}`)).body.waiting;
  assert.equal(migrated.occurrenceId, first.waiting.occurrenceId);
  assert.equal(JSON.parse(fs.readFileSync(runFile, 'utf8')).waiting.occurrenceId, migrated.occurrenceId);
  assert.equal((await call('GET', '/api/runs')).body.find(run => run.id === id).waiting.occurrenceId, migrated.occurrenceId);
  for (const occurrenceId of [undefined, '', 0, null]) {
    assert.equal((await call('POST', `/api/runs/${id}/decision`, { approved: true, occurrenceId })).status, 400);
  }
  assert.equal((await call('POST', `/api/runs/${id}/decision`, { approved: true, occurrenceId: 'wrong' })).status, 409);
  assert.equal((await call('POST', `/api/runs/${id}/decision`, { approved: true, occurrenceId: migrated.occurrenceId })).status, 202);
  const second = await finished(id, 'Waiting');
  assert.equal(second.waiting.message, first.waiting.message);
  assert.notEqual(second.waiting.occurrenceId, migrated.occurrenceId);
  assert.equal((await call('POST', `/api/runs/${id}/decision`, { approved: false, occurrenceId: migrated.occurrenceId })).status, 409);
  assert.equal((await call('GET', `/api/runs/${id}`)).body.waiting.occurrenceId, second.waiting.occurrenceId);
  await restart();
  assert.equal((await call('POST', `/api/runs/${id}/decision`, { approved: false, note: 'stop', occurrenceId: second.waiting.occurrenceId })).status, 202);
  assert.equal((await finished(id, 'Rejected')).status, 'Rejected');
}));

test('a repeated approval step has a different occurrence on each loop round', () => withAutomation(async ({ call, finished }) => {
  const steps = [step('trigger', 'Start', 'a\nb'), step('loop', 'Each'), step('approval', 'Review', 'Same?'), step('merge', 'Merge')];
  assert.equal((await call('PUT', '/api/workflows/loop', file('Loop', steps))).status, 200);
  const id = (await call('POST', '/api/workflows/loop/run', {})).body.run;
  const first = await finished(id, 'Waiting');
  assert.equal((await call('POST', `/api/runs/${id}/decision`, { approved: true, occurrenceId: first.waiting.occurrenceId })).status, 202);
  const second = await finished(id, 'Waiting');
  assert.notEqual(second.waiting.occurrenceId, first.waiting.occurrenceId);
  assert.equal((await call('POST', `/api/runs/${id}/decision`, { approved: true, occurrenceId: first.waiting.occurrenceId })).status, 409);
  assert.equal((await call('POST', `/api/runs/${id}/decision`, { approved: true, occurrenceId: second.waiting.occurrenceId })).status, 202);
  assert.equal((await finished(id, 'Completed')).status, 'Completed');
}));

test('server decisions use the occurrence displayed in the row, not refreshed run data', async () => {
  const source = fs.readFileSync(require.resolve('../panels'), 'utf8');
  const start = source.indexOf('const runMarkup =');
  const end = source.indexOf('\nfunction openReplay', start);
  const activity = {};
  const calls = [];
  const first = { id: 'run', name: 'Test', status: 'Waiting', waiting: { message: 'First?', occurrenceId: 'first"<id>' } };
  const second = { ...first, waiting: { message: 'Second?', occurrenceId: 'second' } };
  const context = {
    server: { runs: [second] }, state: { runs: [] }, shownRuns: null, MAX_DETAILS: 10,
    $: () => activity, refreshServerRuns() {}, date: () => '', badge: () => '',
    escapeHTML: value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]),
    api: async (...args) => { calls.push(args); return {}; }, act: async request => request(),
  };
  const { runRow, renderActivity } = vm.runInNewContext(`${source.slice(start, end)}\n({ runRow, renderActivity })`, context);
  assert.match(runRow(first, 'server'), /data-occurrence-id="first&quot;&lt;id&gt;"/);
  assert.match(runRow({ ...first, waiting: { message: 'Old server' } }, 'server'), /server must be updated/);
  const row = { dataset: { run: 'run', source: 'server', occurrenceId: first.waiting.occurrenceId }, querySelector: () => ({ value: ' note ' }) };
  renderActivity();
  activity.onclick({ target: { closest: selector => selector === '[data-run]' ? row : selector === '[data-decide]' ? { dataset: { decide: 'yes' } } : null } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].occurrenceId, first.waiting.occurrenceId);
  assert.equal(calls[0][2].note, 'note');
});

test('unfinished runs stay visible beyond the finished-run history limit', () => withAutomation(async ({ call, finished, restart, dataDir }) => {
  await call('PUT', '/api/workflows/wait', file('Wait', [step('trigger', 'Start', 'v'), step('approval', 'Review', 'Continue?')]));
  const waitingId = (await call('POST', '/api/workflows/wait/run', {})).body.run;
  await finished(waitingId);
  for (let index = 0; index < 201; index++) {
    const id = `finished-${index}`;
    fs.writeFileSync(path.join(dataDir, 'runs', `${id}.json`), JSON.stringify({
      id, workflowId: 'wait', name: 'Old', trigger: 'manual', status: 'Completed',
      startedAt: `2026-12-29T10:${String(index % 60).padStart(2, '0')}:${String(Math.floor(index / 60)).padStart(2, '0')}.000Z`,
      finishedAt: '2026-12-29T11:00:00.000Z', input: '', output: '', waiting: null, failure: null, trace: [],
    }));
  }
  await restart();
  const listed = (await call('GET', '/api/runs')).body;
  assert.equal(listed.some(run => run.id === waitingId && run.status === 'Waiting'), true);
  assert.equal(listed.filter(run => run.status === 'Completed').length, 200);
}));

test('runs interrupted by a stop are reported and not repeated', () => withAutomation(async ({ call, finished, restart }) => {
  await call('PUT', '/api/workflows/slow', file('Slow', [step('trigger', 'Start', 'x'), step('action', 'Call', '', { kind: 'http', url: 'http://127.0.0.1:1/', retries: '5', retryDelay: '60' })]));
  const { body: { run } } = await call('POST', '/api/workflows/slow/run', {});
  await finished(run, 'Running');
  await restart();
  const result = await finished(run);
  assert.equal(result.status, 'Failed');
  assert.match(result.failure.message, /server stopped/);
}));

test('runs remain queued until a failure is persisted', async () => {
  let release;
  let signalStarted;
  let signalSaveFailure;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const saveFailed = new Promise(resolve => { signalSaveFailure = resolve; });
  let requestCount = 0;
  const api = http.createServer((request, response) => {
    if (++requestCount === 1) {
      release = () => response.end('first');
      signalStarted();
    } else response.end('later');
  });
  const port = await listen(api);
  try {
    await withAutomation(async ({ call, finished, restart, dataDir }) => {
      await call('PUT', '/api/workflows/slow', file('Slow', [
        step('trigger', 'Start', 'x'),
        step('action', 'Call', '', { kind: 'http', url: `http://127.0.0.1:${port}/` }),
      ]));
      const first = (await call('POST', '/api/workflows/slow/run', {})).body.run;
      await started;
      const second = (await call('POST', '/api/workflows/slow/run', {})).body.run;
      const third = (await call('POST', '/api/workflows/slow/run', {})).body.run;
      fs.mkdirSync(path.join(dataDir, 'runs', `${second}.json.tmp`));
      release();
      await finished(first);
      await saveFailed;

      assert.equal((await call('GET', '/api/runs')).body.find(run => run.id === second).status, 'Queued');
      assert.equal((await call('GET', `/api/runs/${second}`)).body.status, 'Queued');
      assert.equal((await call('GET', `/api/runs/${third}`)).body.status, 'Queued');

      fs.rmSync(path.join(dataDir, 'runs', `${second}.json.tmp`), { recursive: true, force: true });
      await restart();
      assert.equal((await finished(second)).status, 'Completed');
      assert.equal((await finished(third)).status, 'Completed');
    }, { log: { error(message) { if (message === 'Automation run could not be saved:') signalSaveFailure(); } } });
  } finally { release?.(); api.close(); }
});

test('accepted runs that had not started are started after a restart', () => withAutomation(async ({ call, finished, restart }) => {
  await call('PUT', '/api/workflows/slow', file('Slow', [step('trigger', 'Start', 'x'), step('action', 'Call', '', { kind: 'http', url: 'http://127.0.0.1:1/', retries: '1', retryDelay: '1' }), step('error', 'Problem'), step('action', 'Tell', 'Told')]));
  const { body: { run: first } } = await call('POST', '/api/workflows/slow/run', {});
  const { body: { run: second } } = await call('POST', '/api/workflows/slow/run', { input: 'later' });
  await finished(first, 'Running');
  assert.equal((await call('GET', `/api/runs/${second}`)).body.status, 'Queued');
  await restart();
  assert.match((await finished(first)).failure.message, /server stopped/);
  const result = await finished(second);
  assert.equal(result.input, 'later');
  assert.equal(result.trace[1].attempts, 2);
}));

test('recovered queued runs follow their persisted FIFO order', () => withAutomation(async ({ call, finished, restart, dataDir }) => {
  const workflow = file('Queue', [step('trigger', 'Start', 'x'), step('memory', 'Remember', 'last')]);
  await call('PUT', '/api/workflows/workflow-queue', workflow);
  const published = JSON.parse(fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8'))[0];
  const startedAt = '2026-12-29T08:59:30.000Z';
  const queuedRun = (id, queueOrder, input) => ({
    id, workflowId: 'workflow-queue', name: 'Queue', trigger: 'manual', status: 'Queued',
    startedAt, queueOrder, finishedAt: null, input, output: '', waiting: null, failure: null,
    trace: [], snapshot: { steps: published.file.steps, workflows: published.file.workflows, memory: [] }, journal: [],
  });
  const legacy = queuedRun('m-legacy', undefined, 'legacy');
  legacy.startedAt = '2026-12-29T09:00:00.000Z';
  delete legacy.queueOrder;
  fs.writeFileSync(path.join(dataDir, 'runs', 'm-legacy.json'), JSON.stringify(legacy));
  fs.writeFileSync(path.join(dataDir, 'runs', 'z-earlier.json'), JSON.stringify(queuedRun('z-earlier', 1, 'earlier')));
  fs.writeFileSync(path.join(dataDir, 'runs', 'a-later.json'), JSON.stringify(queuedRun('a-later', 2, 'later')));
  await restart();
  assert.equal((await finished('z-earlier')).status, 'Completed');
  assert.equal((await finished('a-later')).status, 'Completed');
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8'))[0];
  assert.equal(saved.memory[0].value, 'later');
}));

test('published main workflows are available as a fallback sub-workflow', () => withAutomation(async ({ call, finished }) => {
  const main = file('Main', [
    step('trigger', 'Start', 'x'),
    step('workflow', 'Call helper', 'Helper'),
  ], [{
    name: 'Helper',
    steps: [
      step('trigger', 'Start', 'x'),
      step('workflow', 'Call main', 'Main'),
    ],
  }]);
  assert.equal((await call('PUT', '/api/workflows/main', main)).status, 200);
  const id = (await call('POST', '/api/workflows/main/run', {})).body.run;
  const result = await finished(id);
  assert.equal(result.status, 'Failed');
  assert.match(result.failure.message, /levels deep/);
}));

test('queued workflows that can wait reserve capacity toward the waiting limit', async () => {
  let signalStarted;
  let release;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const api = http.createServer((request, response) => {
    release = () => response.end('ok');
    signalStarted();
  });
  const port = await listen(api);
  try {
    await withAutomation(async ({ call, finished, dataDir, restart }) => {
      const approvalSteps = [step('trigger', 'Start', 'x'), step('approval', 'Review', 'Continue?')];
      await call('PUT', '/api/workflows/limit', file('Limit', [
        step('trigger', 'Start', 'x'),
        step('action', 'Call', '', { kind: 'http', url: `http://127.0.0.1:${port}/` }),
        step('approval', 'Review', 'Continue?'),
      ]));
      for (let index = 0; index < 199; index++) {
        const id = `waiting-${index}`;
        fs.writeFileSync(path.join(dataDir, 'runs', `${id}.json`), JSON.stringify({
          id, workflowId: `old-${index}`, name: 'Old', trigger: 'manual', status: 'Waiting',
          startedAt: `2026-12-29T08:00:${String(index % 60).padStart(2, '0')}.000Z`,
          finishedAt: null, input: 'x', output: '', waiting: { message: 'Continue?' }, failure: null,
          trace: [], snapshot: { steps: approvalSteps, workflows: [], memory: [] }, journal: [],
        }));
      }
      await restart();
      const first = (await call('POST', '/api/workflows/limit/run', {})).body.run;
      await started;
      assert.equal((await call('POST', '/api/workflows/limit/run', {})).status, 429);
      release();
      assert.equal((await finished(first)).status, 'Waiting');
    });
  } finally { release?.(); api.close(); }
});

test('requests end when a server switches protocols or never answers', async () => {
  const api = net.createServer(socket => { socket.on('error', () => {}).once('data', data => { if (data.includes('/switch')) socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n'); }); });
  const port = await listen(api);
  const get = pathname => Integrations.perform({ type: 'http', method: 'GET', url: `http://127.0.0.1:${port}${pathname}` }, () => null, { allowPrivate: true, timeout: 200 });
  try {
    const switched = await get('/switch');
    assert.match(switched.error, /another protocol/);
    assert.equal(switched.retry, false);
    assert.match((await get('/silent')).error, /No complete answer/);
  } finally { api.close(); }
});

test('the API needs the token and rejects workflows that cannot run', () => withAutomation(async ({ call }) => {
  for (const headers of [{}, { Authorization: ['Bearer', 'wrong'].join(' ') }, { Authorization: ['Basic', token].join(' ') }]) assert.equal((await call('GET', '/api/workflows', undefined, headers)).status, 401);
  assert.equal((await call('GET', '/api/nothing')).status, 404);
  assert.equal((await call('GET', '/api/runs/..%2f..%2fcredentials')).status, 404);
  assert.equal((await call('PATCH', '/api/runs')).headers.get('allow'), 'GET');
  assert.equal((await call('PUT', '/api/workflows/a', '{')).status, 400);
  const invalid = await call('PUT', '/api/workflows/a', file('A', [step('trigger', 'S'), step('merge', 'M')]));
  assert.equal(invalid.status, 422);
  assert.match(invalid.body.error, /“A”, step 2: Merge has no branch/);
  assert.deepEqual((await call('GET', '/api/workflows')).body, []);
  assert.equal((await call('GET', '/', undefined, {})).status, 200);
}));

test('credentials are encrypted, never returned and only sent to their server', async () => {
  const api = mockApi(() => [200, 'ok']);
  const port = await listen(api.server);
  const secret = 'value-'.repeat(4);
  try {
    await withAutomation(async ({ call, finished, dataDir, restart }) => {
      const origin = `http://127.0.0.1:${port}`;
      assert.equal((await call('PUT', '/api/credentials/My%20API', { type: 'http', values: { origin, header: 'X-Key', value: secret } })).status, 200);
      assert.deepEqual((await call('GET', '/api/credentials')).body.map(({ name, type }) => ({ name, type })), [{ name: 'My API', type: 'http' }]);
      const stored = fs.readFileSync(path.join(dataDir, 'credentials.json'), 'utf8');
      assert.equal(stored.includes(secret) || stored.includes(Buffer.from(secret).toString('base64').slice(0, 20)), false);
      assert.equal(fs.statSync(path.join(dataDir, 'credentials.json')).mode & 0o777, 0o600);
      const workflow = url => file('W', [step('trigger', 'S', 'x'), step('action', 'Call', '', { kind: 'http', url, credential: 'my api' })]);
      const run = async url => { await call('PUT', '/api/workflows/w', workflow(url)); return finished((await call('POST', '/api/workflows/w/run', {})).body.run); };
      assert.equal((await run(`${origin}/`)).status, 'Completed');
      assert.equal(api.requests[0].headers['x-key'], secret);
      assert.match((await run(`http://localhost:${port}/`)).failure.message, /can only be used for/);
      assert.equal(api.requests.length, 1);
      const missing = await call('PUT', '/api/workflows/w', file('W', [step('trigger', 'S'), step('action', 'Post', '', { kind: 'slack', credential: 'Team' })]));
      assert.deepEqual(missing.body.missingCredentials, ['Team']);
      await restart({ credentialsKey: 'other-'.repeat(4) });
      assert.match((await run(`${origin}/`)).failure.message, /cannot be read with the current/);
      await restart({ credentialsKey: '' });
      assert.equal((await call('PUT', '/api/credentials/b', { type: 'http', values: { origin, value: 'x' } })).status, 409);
      for (const name of fs.readdirSync(path.join(dataDir, 'runs'))) assert.equal(fs.readFileSync(path.join(dataDir, 'runs', name), 'utf8').includes(secret), false);
    });
  } finally { api.server.close(); }
});

test('failed persistence leaves published workflows and credentials unchanged', async () => {
  const api = mockApi(() => [200, 'ok']);
  const port = await listen(api.server);
  try {
    await withAutomation(async ({ call, finished, dataDir, clock, tick }) => {
      const failWrite = async (target, operation) => {
        const temporary = path.join(dataDir, `${target}.tmp`);
        fs.mkdirSync(temporary);
        try { assert.equal((await operation()).status, 500); } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
      };
      const steps = [step('trigger', 'Start', 'x', { start: 'schedule', cron: '0 9 * * *' })];
      const workflow = file('Original', steps);
      assert.equal((await call('PUT', '/api/workflows/w', workflow)).status, 200);
      const original = (await call('GET', '/api/workflows')).body;
      const disk = fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8');
      await failWrite('workflows.json', () => call('PUT', '/api/workflows/w', file('Replacement', steps)));
      await failWrite('workflows.json', () => call('PUT', '/api/workflows/new', workflow));
      assert.deepEqual((await call('GET', '/api/workflows')).body, original);
      clock.now = new Date('2026-12-29T09:00:10Z');
      await failWrite('workflows.json', () => call('DELETE', '/api/workflows/w'));
      assert.deepEqual((await call('GET', '/api/workflows')).body, original);
      assert.equal(fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8'), disk);
      tick();
      const scheduled = (await call('GET', '/api/runs')).body;
      assert.equal(scheduled.length, 1, 'failed deletion preserves the already-due schedule');
      await finished(scheduled[0].id);

      await call('PUT', '/api/workflows/remember', file('Remember', [
        step('trigger', 'Start', 'x'),
        step('memory', 'Keep', 'pending'),
      ]));
      const workflowDiskBeforeMemoryFailure = fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8');
      const temporary = path.join(dataDir, 'workflows.json.tmp');
      fs.mkdirSync(temporary);
      let memoryFailure;
      let memoryRun;
      try {
        memoryRun = (await call('POST', '/api/workflows/remember/run', {})).body.run;
        memoryFailure = await finished(memoryRun);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
      assert.equal(memoryFailure.status, 'Failed');
      assert.equal(memoryFailure.failure.message, 'The run could not be saved');
      const listedMemoryFailure = (await call('GET', '/api/runs')).body.find(run => run.id === memoryRun);
      assert.equal(listedMemoryFailure.status, 'Failed');
      assert.equal(listedMemoryFailure.failure.message, 'The run could not be saved');
      const savedMemoryFailure = (await call('GET', `/api/runs/${memoryRun}`)).body;
      assert.equal(savedMemoryFailure.status, 'Failed');
      assert.equal(savedMemoryFailure.failure.message, 'The run could not be saved');
      assert.equal(fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8'), workflowDiskBeforeMemoryFailure);
      const publishedAfterFailure = JSON.parse(fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8'));
      assert.deepEqual(publishedAfterFailure.find(item => item.id === 'remember').memory, []);

      const laterRun = (await call('POST', '/api/workflows/remember/run', {})).body.run;
      const later = await finished(laterRun);
      assert.equal(later.status, 'Completed');
      assert.match(later.trace[1].output, /\(none\)/);

      await call('PUT', '/api/workflows/waiting-memory', file('Waiting memory', [
        step('trigger', 'Start', 'x'),
        step('memory', 'Keep', 'pending'),
        step('approval', 'Review', 'Continue?'),
      ]));
      const diskBeforeWaitingMemoryFailure = fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8');
      fs.mkdirSync(temporary);
      let waitingMemoryRun;
      let waitingMemoryFailure;
      try {
        waitingMemoryRun = (await call('POST', '/api/workflows/waiting-memory/run', {})).body.run;
        waitingMemoryFailure = await finished(waitingMemoryRun);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
      assert.equal(waitingMemoryFailure.status, 'Failed');
      assert.equal(waitingMemoryFailure.failure.message, 'The run could not be saved');
      assert.equal(waitingMemoryFailure.waiting, null);
      assert.equal(fs.readFileSync(path.join(dataDir, 'workflows.json'), 'utf8'), diskBeforeWaitingMemoryFailure);

      const origin = `http://127.0.0.1:${port}`;
      const credential = value => ({ type: 'http', values: { origin, header: 'X-Key', value } });
      assert.equal((await call('PUT', '/api/credentials/key', credential('original'))).status, 200);
      const stored = fs.readFileSync(path.join(dataDir, 'credentials.json'), 'utf8');
      await failWrite('credentials.json', () => call('PUT', '/api/credentials/key', credential('replacement')));
      await failWrite('credentials.json', () => call('PUT', '/api/credentials/new', credential('new')));
      await failWrite('credentials.json', () => call('DELETE', '/api/credentials/key'));
      assert.deepEqual((await call('GET', '/api/credentials')).body.map(entry => entry.name), ['key']);
      assert.equal(fs.readFileSync(path.join(dataDir, 'credentials.json'), 'utf8'), stored);
      const sending = file('Sending', [step('trigger', 'Start', 'x'), step('action', 'Send', '', { kind: 'http', url: origin, credential: 'key' })]);
      assert.equal((await call('PUT', '/api/workflows/send', sending)).status, 200);
      const run = (await call('POST', '/api/workflows/send/run', {})).body.run;
      assert.equal((await finished(run)).status, 'Completed');
      assert.equal(api.requests[0].headers['x-key'], 'original');
    });
  } finally { api.server.close(); }
});

test('private addresses are blocked unless allowed', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '172.20.0.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1', '2002:7f00:1::', '64:ff9b::7f00:1']) assert.equal(Integrations.isPublicAddress(address), false, address);
  for (const address of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(Integrations.isPublicAddress(address), true, address);
  const api = mockApi(() => [302, '', { Location: '/other' }]);
  const port = await listen(api.server);
  try {
    for (const host of ['127.0.0.1', 'localhost', '2130706433', '0x7f.1', '[::1]', '[::ffff:127.0.0.1]']) {
      const result = await Integrations.perform({ type: 'http', method: 'GET', url: `http://${host}:${port}/`, body: '' }, () => null);
      assert.deepEqual([result.ok, result.retry], [false, false], host);
      assert.match(result.error, /private network/, host);
    }
    assert.equal(api.requests.length, 0);
    const redirect = await Integrations.perform({ type: 'http', method: 'GET', url: `http://127.0.0.1:${port}/`, body: '' }, () => null, { allowPrivate: true });
    assert.match(redirect.error, /302 \(redirects are not followed\)/);
    assert.equal(api.requests.length, 1);
  } finally { api.server.close(); }
});

test('posts Slack messages without revealing the webhook address in errors', async () => {
  const api = mockApi(count => (count === 1 ? [200, 'ok'] : [404, 'no_service']));
  const port = await listen(api.server);
  try {
    const credential = () => ({ type: 'slack', values: { url: `http://127.0.0.1:${port}/secret-path` } });
    const post = () => Integrations.perform({ type: 'slack', credential: 'Team', message: 'Hi' }, credential, { allowPrivate: true });
    assert.equal((await post()).ok, true);
    assert.deepEqual(JSON.parse(api.requests[0].body), { text: 'Hi' });
    assert.deepEqual(await post(), { ok: false, error: 'Slack answered 404: no_service', retry: false });
  } finally { api.server.close(); }
});

test('SMTP rejects cumulative unsolicited data', async () => {
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    for (let index = 0; index < 8000; index++) socket.write('250-continued\r\n');
    socket.write('250 done\r\n');
  });
  const port = await listen(server);
  try {
    const credential = () => ({ type: 'email', values: { host: '127.0.0.1', port: String(port), security: 'none', user: '', password: '', from: 'bot@example.com' } });
    const result = await Integrations.perform({ type: 'email', credential: 'Mail', to: 'a@example.com', subject: 'Test', message: 'Hi' }, credential, { allowPrivate: true, timeout: 500 });
    assert.equal(result.error, 'The mail server sent too much');
  } finally { server.close(); }
});

test('SMTP supports implicit TLS, STARTTLS and AUTH PLAIN', async () => {
  const tls = require('node:tls');
  const { spawnSync } = require('node:child_process');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-workflows-smtp-'));
  const keyPath = path.join(directory, 'key.pem');
  const certPath = path.join(directory, 'cert.pem');
  try {
    const generated = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ], { encoding: 'utf8' });
    assert.ifError(generated.error);
    assert.equal(generated.status, 0, generated.stderr);
    const key = fs.readFileSync(keyPath);
    const cert = fs.readFileSync(certPath);
    const secureContext = tls.createSecureContext({ key, cert });

    const createSmtpServer = security => {
      const commands = [];
      const serve = (socket, encrypted, greeting = true) => {
        let buffer = '';
        let inData = false;
        const onData = chunk => {
          buffer += chunk;
          for (let at; (at = buffer.indexOf('\r\n')) !== -1;) {
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            if (inData) {
              if (line === '.') { inData = false; socket.write('250 queued\r\n'); }
              continue;
            }
            commands.push({ line, encrypted });
            if (line === 'STARTTLS') {
              socket.write('220 begin TLS\r\n');
              socket.off('data', onData);
              const secured = new tls.TLSSocket(socket, { isServer: true, secureContext });
              secured.on('error', () => {});
              serve(secured, true, false);
            } else if (line.startsWith('EHLO')) socket.write('250-mail\r\n250 AUTH PLAIN\r\n');
            else if (line.startsWith('AUTH PLAIN ')) socket.write('235 authenticated\r\n');
            else if (line === 'DATA') { inData = true; socket.write('354 go\r\n'); }
            else socket.write('250 OK\r\n');
          }
        };
        socket.on('error', () => {}).on('data', onData);
        if (greeting) socket.write('220 mail\r\n');
      };
      const server = security === 'tls'
        ? tls.createServer({ key, cert }, socket => serve(socket, true))
        : net.createServer(socket => serve(socket, false));
      return { server, commands };
    };
    for (const security of ['tls', 'starttls']) {
      const smtp = createSmtpServer(security);
      const port = await listen(smtp.server);
      try {
        const credential = () => ({
          type: 'email',
          values: { host: '127.0.0.1', port: String(port), security, user: 'user', password: 'pass', from: 'bot@example.com' },
        });
        const result = await Integrations.perform({
          type: 'email', credential: 'Mail', to: 'a@example.com', subject: 'Test', message: 'Hi',
        }, credential, { allowPrivate: true, ca: cert, timeout: 3000 });
        assert.deepEqual(result, { ok: true, output: 'Email sent to a@example.com' }, security);
        assert.deepEqual(smtp.commands.map(({ line }) => line.startsWith('AUTH PLAIN ') ? 'AUTH PLAIN' : line).slice(0, security === 'tls' ? 3 : 4),
          security === 'tls'
            ? ['EHLO open-workflows', 'AUTH PLAIN', 'MAIL FROM:<bot@example.com>']
            : ['EHLO open-workflows', 'STARTTLS', 'EHLO open-workflows', 'AUTH PLAIN']);
        assert.equal(smtp.commands.find(({ line }) => line.startsWith('AUTH PLAIN ')).line,
          `AUTH PLAIN ${Buffer.from('\0user\0pass').toString('base64')}`);
        assert.deepEqual(smtp.commands.map(({ encrypted }) => encrypted).slice(0, security === 'tls' ? 3 : 4),
          security === 'tls' ? [true, true, true] : [false, false, true, true]);
      } finally { smtp.server.close(); }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('SMTP rejects unexpected plaintext data when switching to STARTTLS', async () => {
  const server = net.createServer(socket => {
    let buffer = '';
    socket.on('error', () => {}).on('data', chunk => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf('\r\n')) !== -1;) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (line.startsWith('EHLO')) socket.write('250-mail\r\n250 STARTTLS\r\n');
        else if (line === 'STARTTLS') socket.write('220 begin TLS\r\n250 unsolicited plaintext\r\n');
      }
    });
    socket.write('220 mail\r\n');
  });
  const port = await listen(server);
  try {
    const credential = () => ({
      type: 'email',
      values: { host: '127.0.0.1', port: String(port), security: 'starttls', user: '', password: '', from: 'bot@example.com' },
    });
    const result = await Integrations.perform({
      type: 'email', credential: 'Mail', to: 'a@example.com', subject: 'Test', message: 'Hi',
    }, credential, { allowPrivate: true, timeout: 3000 });
    assert.match(result.error, /unexpected data before encryption/);
  } finally {
    server.close();
  }
});

test('sends email over SMTP and does not repeat a message that was handed over', async () => {
  const sessions = [];
  let last = '250 queued';
  const server = net.createServer(socket => {
    const session = { commands: [], data: '' };
    sessions.push(session);
    let inData = false;
    let buffer = '';
    socket.on('error', () => {});
    socket.write('220 mail\r\n');
    socket.on('data', chunk => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf('\r\n')) !== -1;) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (inData) { if (line === '.') { inData = false; socket.write(`${last}\r\n`); } else session.data += `${line}\n`; continue; }
        session.commands.push(line);
        if (line === 'DATA') { inData = true; socket.write('354 go\r\n'); } else socket.write(line.startsWith('EHLO') ? '250-mail\r\n250 OK\r\n' : line.includes('nobody') ? '550 unknown\r\n' : '250 OK\r\n');
      }
    });
  });
  const port = await listen(server);
  try {
    const credential = () => ({ type: 'email', values: { host: '127.0.0.1', port: String(port), security: 'none', user: '', password: '', from: 'bot@example.com' } });
    const mail = changes => Integrations.perform({ type: 'email', credential: 'Mail', to: 'a@example.com, b@example.com', subject: 'Grüße an alle, die das lesen ✓', message: 'Hallo\n.\nWelt ✓', ...changes }, credential, { allowPrivate: true });
    assert.deepEqual(await mail(), { ok: true, output: 'Email sent to a@example.com, b@example.com' });
    assert.deepEqual(sessions[0].commands.slice(1, 5), ['MAIL FROM:<bot@example.com>', 'RCPT TO:<a@example.com>', 'RCPT TO:<b@example.com>', 'DATA']);
    const [head, body] = sessions[0].data.split('\n\n');
    assert.equal(Buffer.from(body, 'base64').toString(), 'Hallo\n.\nWelt ✓');
    const subject = /Subject: ((?:.|\n )*)/.exec(head)[1];
    assert.equal(subject.split(/\s+/).map(word => Buffer.from(/\?B\?(.*)\?=/.exec(word)[1], 'base64').toString()).join(''), 'Grüße an alle, die das lesen ✓');
    assert.equal((await mail({ to: 'nobody@example.com' })).retry, false);
    assert.match((await mail({ to: 'a@example.com>\r\nDATA' })).error, /email addresses/);
    last = '451 try later';
    assert.deepEqual(await mail(), { ok: false, error: 'The mail server answered: 451 try later', retry: false });
  } finally { server.close(); }
});

test('checks credentials before saving them', () => {
  const check = Integrations.checkCredential;
  assert.deepEqual(check('http', { origin: 'https://api.example.com/path', value: 'x' }), { origin: 'https://api.example.com', header: 'Authorization', value: 'x' });
  assert.throws(() => check('http', { origin: 'http://api.example.com', value: 'x' }), /https/);
  assert.throws(() => check('http', { origin: 'https://a.example', header: 'Host', value: 'x' }), /header name/);
  assert.throws(() => check('http', { origin: 'https://a.example', value: 'x\r\nY: z' }), /not valid/);
  assert.throws(() => check('email', { host: 'mail.example.com', port: '25', security: 'none', user: 'u', password: 'p', from: 'a@b.example' }), /only be used with encryption/);
  assert.equal(check('email', { host: 'mail.example.com', port: '25', security: 'tls', password: '  secret  ', from: 'a@b.example' }).password, '  secret  ');
  assert.throws(() => check('constructor', {}), /not known/);
});

test('the AI assistant proposes a checked workflow or asks a question', async () => {
  let content;
  const api = mockApi(() => [200, JSON.stringify({ choices: [{ message: { content } }] })]);
  const port = await listen(api.server);
  try {
    await withAutomation(async ({ call }) => {
      const workflow = file('W', [step('trigger', 'Start', 'x')]);
      assert.equal((await call('POST', '/api/assist', { prompt: 'add', workflow })).status, 409);
      await call('PUT', '/api/credentials/ai', { type: 'ai', values: { url: `http://127.0.0.1:${port}/v1/chat/completions`, model: 'test', key: 'k' } });
      assert.equal((await call('GET', '/api/status')).body.assistant, true);
      const ask = () => call('POST', '/api/assist', { prompt: 'Add a greeting', workflow });
      content = `\`\`\`json\n${JSON.stringify({ name: 'W', steps: [...workflow.steps, step('action', 'Greet', 'Hi')] })}\n\`\`\``;
      assert.deepEqual((await ask()).body.workflow.steps.map(item => item.name), ['Start', 'Greet']);
      assert.match(api.requests[0].body, /Add a greeting/);
      content = '{"question":"Which step?"}';
      assert.deepEqual((await ask()).body, { question: 'Which step?' });
      for (const bad of ['sorry', '{"name":"W","steps":[]}', JSON.stringify({ steps: [step('action', 'A')] }), 'null']) { content = bad; assert.equal((await ask()).status, 502, bad); }
    });
  } finally { api.server.close(); }
});

test('automation is off by default and refuses unsafe settings', async () => {
  assert.equal(fromEnvironment({}, 4), null);
  assert.throws(() => fromEnvironment({ AUTOMATION_TOKEN: token, DATA_DIR: '/unused' }, 2), /single process/);
  assert.throws(() => fromEnvironment({ AUTOMATION_TOKEN: 'short', DATA_DIR: '/unused' }, 1), /at least 16/);
  assert.throws(() => fromEnvironment({ AUTOMATION_TOKEN: token }, 1), /DATA_DIR/);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: '0', WEB_CONCURRENCY: '2', AUTOMATION_TOKEN: token }, stdio: 'ignore' });
  assert.equal(await new Promise(resolve => child.on('exit', resolve)), 1);
});

test('templates can be published', () => withAutomation(async ({ call }) => {
  for (const template of require('../templates')) {
    const response = await call('PUT', `/api/workflows/${template.id}`, Schema.exportWorkflow(template, template.workflows));
    assert.equal(response.status, 200, `${template.id}: ${response.body.error}`);
  }
}));
