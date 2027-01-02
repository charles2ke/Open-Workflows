const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Versions = require('../versions');
const Schema = require('../schema');
const Memory = require('../memory');
const Runner = require('../runner');

const source = fs.readFileSync(require.resolve('../panels'), 'utf8');
const appSource = fs.readFileSync(require.resolve('../app'), 'utf8');
const start = source.indexOf('const AI_SETTING_LABELS =');
const end = source.indexOf('\n// Asks the server\'s model', start);
const renderChanges = vm.runInNewContext(`${source.slice(start, end)}\naiChangeDetails`, {
  Versions,
  escapeHTML: value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]),
});

test('AI confirmation shows current and proposed outgoing-action and Code settings', () => {
  const before = {
    name: 'Workflow',
    steps: [
      { id: 'send', type: 'action', name: 'Send', kind: 'http', url: 'https://old.example', credential: 'Old token' },
      { id: 'script', type: 'code', name: 'Transform', config: 'return "old";' },
    ],
  };
  const after = {
    name: 'Workflow',
    steps: [
      { ...before.steps[0], url: 'https://new.example', credential: 'New token' },
      { ...before.steps[1], config: 'return "new";' },
    ],
  };
  const html = renderChanges(before, after);

  assert.match(html, /Destination URL/);
  assert.match(html, /https:\/\/old\.example/);
  assert.match(html, /https:\/\/new\.example/);
  assert.match(html, /Credential/);
  assert.match(html, /Old token/);
  assert.match(html, /New token/);
  assert.match(html, /<th scope="row">Code<\/th>/);
  assert.match(html, /return &quot;old&quot;;/);
  assert.match(html, /return &quot;new&quot;;/);
});

test('AI confirmation shows complete added and removed settings as escaped text', () => {
  const before = { name: 'Before', steps: [{ id: 'old', type: 'action', name: 'Old', url: 'https://old.example' }] };
  const after = {
    name: 'After',
    steps: [{ id: 'new', type: 'action', name: '<img src=x>', url: 'https://new.example' }],
  };
  const html = renderChanges(before, after);

  assert.match(html, /Workflow name/);
  assert.match(html, /Added step:/);
  assert.match(html, /Removed step: Old/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /https:\/\/old\.example/);
  assert.match(html, /https:\/\/new\.example/);
  assert.doesNotMatch(html, /<img src=x>/);
});

test('AI Apply rejects workflow changes made while the confirmation is open', async () => {
  for (const mode of ['adopted', 'already adopted', 'unsaved', 'memory', 'versions', 'local', 'unchanged', 'moved to library']) {
    const state = { id: 'workflow', name: 'Original', steps: [{ id: 'step', type: 'agent', name: 'Step' }] };
    let stored = JSON.stringify(state);
    let library = '[]';
    let versions = null;
    let saves = 0;
    const elements = Object.fromEntries(['#assistant-reply', '#prompt-form button', '#ai-cancel', '#ai-apply', '#modal', '#prompt'].map(key => [key, {
      classList: { add() {}, remove() {} },
      close() {},
    }]));
    const context = {
      state, selectedId: 'step', currentView: 'editor', Versions,
      $: selector => elements[selector],
      readStorage: () => [stored, versions, library],
      syncStorage: () => {
        if (mode === 'adopted') Object.assign(state, JSON.parse(stored));
      },
      api: async () => ({ workflow: { name: 'Proposed', steps: state.steps } }),
      Schema: { exportWorkflow: workflow => workflow, importWorkflow: workflow => workflow },
      id: () => 'new', workflowNameError: () => '', allWorkflows: () => [state],
      openModal() {}, aiChangeDetails: () => '', changed() {}, render() {},
      save: () => { saves++; return true; }, NOT_SAVED: 'Not saved',
    };
    const askModel = vm.runInNewContext(`${source.slice(source.indexOf('function aiStoredWorkflow'))}\naskModel`, context);
    await askModel('change the name');
    if (mode === 'adopted' || mode === 'already adopted' || mode === 'unsaved') stored = JSON.stringify({ ...state, name: 'Other tab' });
    if (mode === 'memory') stored = JSON.stringify({ ...state, memory: [{ key: 'other', value: 'tab' }] });
    if (mode === 'versions') versions = JSON.stringify([{ id: 'new-version', steps: [] }]);
    if (mode === 'already adopted') Object.assign(state, JSON.parse(stored));
    if (mode === 'local') state.name = 'Local edit';
    if (mode === 'moved to library') {
      library = JSON.stringify([state]);
      stored = JSON.stringify({ id: 'another-workflow', name: 'Another', steps: [] });
    }
    elements['#ai-apply'].onclick();
    if (mode === 'unchanged' || mode === 'moved to library') {
      assert.equal(state.name, 'Proposed');
      assert.equal(saves, 1);
    } else {
      assert.notEqual(state.name, 'Proposed');
      assert.equal(saves, 0);
      assert.match(elements['#assistant-reply'].textContent, /workflow changed/i);
    }
  }
});

test('workflow rename checks block callers and duplicate names', () => {
  const start = source.indexOf('const nestedWorkflows =');
  const end = source.indexOf('\n// Adds an imported file', start);
  const checks = vm.runInNewContext(`${source.slice(start, end)}\n({ workflowRenameBlocker, workflowNameConflict, workflowNameError })`, { Schema });
  const target = { name: 'Helper', steps: [] };
  const caller = { name: 'Main', steps: [{ type: 'workflow', config: ' helper ' }] };
  const unrelated = { name: 'Other', steps: [] };
  const duplicate = { name: ' helper ', steps: [] };
  assert.equal(checks.workflowRenameBlocker(target, [target, caller]), caller);
  assert.equal(checks.workflowRenameBlocker(target, [target, unrelated]), undefined);
  target.steps.push({ type: 'workflow', config: 'Helper' });
  assert.equal(checks.workflowRenameBlocker(target, [target]), target);
  target.steps = [];
  assert.equal(checks.workflowNameConflict(' helper ', target, [target, duplicate]), duplicate);
  assert.equal(checks.workflowNameConflict('New name', target, [target, caller]), undefined);
  assert.match(checks.workflowNameError(' helper ', target, [target, duplicate]), /already has this name/);
  assert.match(checks.workflowNameError('New name', target, [target, caller]), /calls it/);
  assert.equal(checks.workflowNameError('New name', target, [target, unrelated]), '');
});

test('duplicate remaps a workflow self-call to the new workflow name', () => {
  const start = source.indexOf('const duplicateWorkflow =');
  const end = source.indexOf('\nasync function libraryAction', start);
  const duplicateWorkflow = vm.runInNewContext(`${source.slice(start, end)}\nduplicateWorkflow`, {
    Schema,
    uniqueName: name => `${name} copy`,
    newWorkflow: workflow => workflow,
    id: (() => { let next = 0; return () => `copy-${++next}`; })(),
  });
  const duplicate = duplicateWorkflow({
    name: 'Helper',
    tags: ['tag'],
    steps: [
      { id: 'self', type: 'workflow', config: ' helper ' },
      { id: 'other', type: 'workflow', config: 'Other' },
    ],
  });
  assert.equal(duplicate.name, 'Helper copy');
  assert.deepEqual(duplicate.steps.map(step => step.config), ['Helper copy', 'Other']);
  assert.notEqual(duplicate.steps[0].id, 'self');
});

test('changing condition branching maintains matching markers and inner steps', () => {
  const start = appSource.indexOf('function changeConditionBranch(');
  const end = appSource.indexOf('\n// Adds one or more kinds of steps', start);
  const change = vm.runInNewContext(`${appSource.slice(start, end)}\nchangeConditionBranch`, {
    Schema,
    NL2Flow: { TEMPLATES: { merge: ['Merge', '', ''] } },
    id: () => 'new-merge',
  });
  const steps = [{ id: 'check', type: 'condition', name: 'Check' }, { id: 'after', type: 'action' }];
  change(steps, 0, true);
  steps[0].otherwise = 'branch';
  assert.deepEqual(steps.map(step => step.type), ['condition', 'merge', 'action']);
  steps.splice(1, 0, { id: 'inner', type: 'action' }, { id: 'else', type: 'else' }, { id: 'fallback', type: 'action' });
  change(steps, 0, false);
  delete steps[0].otherwise;
  assert.deepEqual(steps.map(step => step.id), ['check', 'inner', 'fallback', 'after']);
  assert.equal(Schema.structure(steps).problems.length, 0);
});

test('reset drops run details only after the workflow save succeeds', () => {
  const start = appSource.indexOf('function resetWorkflow()');
  const end = appSource.indexOf("\n$('#reset-button').onclick", start);
  let state = { id: 'workflow', runs: [{ id: 'run' }] };
  let saved = true;
  const events = [];
  const { resetWorkflow, getState } = vm.runInNewContext(`${appSource.slice(start, end)}\n({ resetWorkflow, getState: () => state })`, {
    defaults: { name: 'Demo', steps: [], runs: [], versions: [], memory: [] },
    state,
    workflowNameError: () => '',
    allWorkflows: () => [],
    toast: message => events.push(message),
    copy: value => JSON.parse(JSON.stringify(value)),
    cleanWorkflow: value => value,
    undoLog: { reset() {} },
    selectedId: '', evaluation: null, testInput: null, breakpoints: new Set(), debugLimit: null,
    save: () => { events.push('save'); return saved; },
    dropRunDetails: runs => events.push(['drop', runs]),
    render() {},
  });

  assert.equal(resetWorkflow(), true);
  assert.deepEqual(events.map(event => Array.isArray(event) ? event[0] : event), ['save', 'drop', 'Demo reset']);
  assert.equal(events[1][1][0].id, 'run');
  events.length = 0;
  getState().runs = [{ id: 'preserved' }];
  const before = getState();
  saved = false;
  assert.equal(resetWorkflow(), false);
  assert.equal(getState(), before);
  assert.equal(getState().runs[0].id, 'preserved');
  assert.deepEqual(events, ['save', 'Changes not saved. Check browser storage.']);
});

test('a failed completed-run save retains its pending approval details', () => {
  const start = source.indexOf('function finishRun(');
  const end = source.indexOf('\nfunction decideRun', start);
  const run = { id: 'run', status: 'Waiting', waiting: 'Approve?' };
  const oldDetails = [{ id: 'run', trace: [], more: 0, pending: { steps: [], workflows: [], memory: [], input: '', journal: [{ ok: true }] } }];
  let details = oldDetails;
  const writes = [];
  let saveResult = false;
  const context = {
    state: { runs: [run], memory: [] },
    Memory: { remember: entries => entries },
    cut: value => value,
    MAX_TRACE: 100,
    Schema: { dependencies: () => [] },
    compactTrace: trace => trace,
    writeRunDetails: entries => { writes.push(entries); details = entries; return true; },
    readRunDetails: () => details,
    trimRunHistory: runs => runs,
    save: () => saveResult,
    dropRunDetails: () => { details = []; },
    currentView: '',
    render() {},
    toast() {},
    NOT_SAVED: 'Not saved',
  };
  const finishRun = vm.runInNewContext(`${source.slice(start, end)}\nfinishRun`, context);
  const completed = { status: 'Completed', steps: [], output: 'done', trace: [], remembered: [], journal: [] };
  const snapshot = { steps: [], workflows: [], memory: [], input: '' };
  finishRun(run, completed, snapshot);
  assert.equal(writes.length, 1);
  assert.equal(writes[0], oldDetails);
  assert.equal(details, oldDetails);
  assert.equal(run.status, 'Waiting');
  assert.equal(run.waiting, 'Approve?');
  saveResult = true;
  finishRun(run, completed, snapshot);
  assert.equal(writes.length, 2);
  assert.equal(Object.hasOwn(details[0], 'pending'), false);
});

test('a failed initial preview save removes its placeholder run', () => {
  const start = source.indexOf('function finishRun(');
  const end = source.indexOf('\nfunction decideRun', start);
  const run = { id: 'new-run', name: 'Preview' };
  const state = { runs: [run], memory: [] };
  const context = {
    state,
    Memory: { remember: entries => entries },
    cut: value => value,
    MAX_TRACE: 100,
    Schema: { dependencies: () => [] },
    compactTrace: trace => trace,
    writeRunDetails: () => true,
    readRunDetails: () => [],
    trimRunHistory: runs => runs,
    save: () => false,
    dropRunDetails() {},
    currentView: '',
    render() {},
    toast() {},
    NOT_SAVED: 'Not saved',
  };
  const finishRun = vm.runInNewContext(`${source.slice(start, end)}\nfinishRun`, context);
  finishRun(run, { status: 'Completed', steps: [], output: 'done', trace: [], remembered: [], journal: [] }, { steps: [], workflows: [], memory: [], input: '' });
  assert.deepEqual(state.runs, []);
});

test('waiting previews checkpoint memory without replaying stale writes', () => {
  const start = source.indexOf('function finishRun(');
  const end = source.indexOf('\nconst TRACE_OK', start);
  const step = (type, name, config = '') => ({ type, name, config });
  const steps = [step('trigger', 'Start', 'old'), step('memory', 'Before', 'key'), step('approval', 'First', '?'), step('action', 'Change', 'after'), step('memory', 'After', 'key'), step('approval', 'Second', '?')];
  const snapshot = { steps, workflows: [], memory: [], input: 'old' };
  const run = { id: 'run' };
  const state = { runs: [run], memory: [] };
  let details = [];
  let saveResult = true;
  const context = {
    state, Memory, Runner, Schema, cut: value => value, MAX_TRACE: 100,
    compactTrace: trace => trace,
    readRunDetails: () => details,
    writeRunDetails: entries => { details = JSON.parse(JSON.stringify(entries)); return true; },
    dropRunDetails: () => { details = []; },
    trimRunHistory: runs => runs,
    save: () => saveResult,
    currentView: '', render() {}, toast() {}, syncStorage() {},
  };
  const { finishRun, decideRun } = vm.runInNewContext(`${source.slice(start, end)}\n({ finishRun, decideRun })`, context);
  finishRun(run, Runner.runSteps(steps, 'old', { approvals: 'ask' }), snapshot);
  assert.equal(run.status, 'Waiting');
  assert.equal(Memory.recall(state.memory, 'key').value, 'old');
  state.memory = Memory.remember(state.memory, 'key', 'new');
  saveResult = false;
  decideRun(run, true, '', run.occurrenceId);
  assert.equal(run.status, 'Waiting');
  assert.equal(Memory.recall(state.memory, 'key').value, 'new');
  assert.equal(details[0].pending.journal.length, 0);
  saveResult = true;
  decideRun(run, true, '', run.occurrenceId);
  assert.equal(run.status, 'Waiting');
  assert.equal(Memory.recall(state.memory, 'key').value, 'after: old');
  state.memory = Memory.remember(state.memory, 'key', 'newer');
  decideRun(run, true, '', run.occurrenceId);
  assert.equal(run.status, 'Completed');
  assert.equal(Memory.recall(state.memory, 'key').value, 'newer');
});

test('local decisions reject a stale displayed occurrence after another tab advances', () => {
  for (const steps of [
    [{ type: 'trigger', name: 'Start', config: 'x' }, { type: 'approval', name: 'First', config: 'Same?' }, { type: 'approval', name: 'Second', config: 'Same?' }],
    [{ type: 'trigger', name: 'Start', config: 'a\nb' }, { type: 'loop', name: 'Each' }, { type: 'approval', name: 'Review', config: 'Same?' }, { type: 'merge', name: 'Merge' }],
  ]) {
    const run = { id: 'run', name: 'Workflow' };
    const state = { runs: [run], memory: [] };
    let details = [];
    let saves = 0;
    const messages = [];
    const activity = {};
    const context = {
      state, Memory, Runner, Schema, cut: value => value, MAX_TRACE: 100, MAX_DETAILS: 10,
      compactTrace: trace => trace, readRunDetails: () => details,
      writeRunDetails: entries => { details = JSON.parse(JSON.stringify(entries)); return true; },
      dropRunDetails() {}, trimRunHistory: runs => runs,
      save: () => { saves++; return true; }, syncStorage() {},
      currentView: '', render() {}, toast: message => messages.push(message),
      server: null, $: () => activity, date: () => '', badge: () => '', escapeHTML: value => String(value ?? ''),
    };
    const start = source.indexOf('function finishRun(');
    const end = source.indexOf('\nfunction openReplay', start);
    const { finishRun, decideRun, runRow, renderActivity } = vm.runInNewContext(`${source.slice(start, end)}\n({ finishRun, decideRun, runRow, renderActivity })`, context);
    finishRun(run, Runner.runSteps(steps, undefined, { approvals: 'ask' }), { steps, workflows: [], memory: [], input: steps[0].config });
    const displayed = { ...run };
    assert.match(runRow(displayed, 'local'), /data-occurrence-id="0"/);
    const legacy = { ...run };
    delete legacy.occurrenceId;
    assert.match(runRow(legacy, 'local'), /data-occurrence-id="0"/);
    decideRun(run, true, '', displayed.occurrenceId);
    assert.equal(run.status, 'Waiting');
    assert.notEqual(run.occurrenceId, displayed.occurrenceId);
    state.runs = [{ ...run }];
    const before = JSON.stringify(details);
    const beforeSaves = saves;
    const row = { dataset: { run: 'run', source: 'local', occurrenceId: displayed.occurrenceId }, querySelector: () => ({ value: '' }) };
    renderActivity();
    activity.onclick({ target: { closest: selector => selector === '[data-run]' ? row : selector === '[data-decide]' ? { dataset: { decide: 'yes' } } : null } });
    assert.equal(JSON.stringify(details), before);
    assert.equal(saves, beforeSaves);
    assert.match(messages.at(-1), /approval has changed/i);
    decideRun(run, true, '', run.occurrenceId);
    assert.equal(state.runs[0].status, 'Completed');
  }
});

test('legacy waiting previews do not overwrite newer memory on approval', () => {
  const start = source.indexOf('function finishRun(');
  const end = source.indexOf('\nconst TRACE_OK', start);
  const steps = [{ type: 'trigger', name: 'Start', config: 'old' }, { type: 'memory', name: 'Remember', config: 'key' }, { type: 'approval', name: 'Review', config: '?' }];
  const snapshot = { steps, workflows: [], memory: [], input: 'old', journal: [] };
  const run = { id: 'run', status: 'Waiting', waiting: '?' };
  const state = { runs: [run], memory: Memory.remember([], 'key', 'new') };
  let details = [{ id: 'run', pending: snapshot }];
  const context = {
    state, Memory, Runner, Schema, cut: value => value, MAX_TRACE: 100,
    compactTrace: trace => trace, readRunDetails: () => details,
    writeRunDetails: entries => { details = entries; return true; },
    dropRunDetails() {}, trimRunHistory: runs => runs, save: () => true,
    currentView: '', render() {}, toast() {}, syncStorage() {},
  };
  const decideRun = vm.runInNewContext(`${source.slice(start, end)}\ndecideRun`, context);
  decideRun(run, true, '', '0');
  assert.equal(run.status, 'Completed');
  assert.equal(Memory.recall(state.memory, 'key').value, 'new');
  run.status = 'Waiting';
  state.memory = [];
  details = [{ id: 'run', pending: snapshot }];
  decideRun(run, false, '', '0');
  assert.equal(run.status, 'Rejected');
  assert.equal(Memory.recall(state.memory, 'key').value, 'old');
});

test('approving an older preview keeps memory saved by a later preview', () => {
  const Runner = require('../runner');
  const Memory = require('../memory');
  const start = source.indexOf('function finishRun(');
  const end = source.indexOf('\nconst TRACE_OK', start);
  const step = (type, name, config) => ({ id: name, type, name, description: '', config });
  const steps = [step('trigger', 'Start', 'x'), step('memory', 'Keep', 'last'), step('approval', 'Review', 'Approve?')];
  const state = { runs: [], memory: [] };
  let details = [];
  const context = {
    state,
    Runner,
    Memory,
    cut: value => value,
    MAX_TRACE: 100,
    Schema: { dependencies: () => [] },
    compactTrace: trace => trace,
    writeRunDetails: entries => { details = entries; return true; },
    readRunDetails: () => details,
    trimRunHistory: runs => runs,
    save: () => true,
    dropRunDetails() {},
    currentView: '',
    render() {},
    toast() {},
    syncStorage() {},
  };
  const { finishRun, decideRun } = vm.runInNewContext(`${source.slice(start, end)}\n;({ finishRun, decideRun })`, context);
  const preview = input => {
    const run = { id: input };
    state.runs = [run, ...state.runs];
    const result = Runner.runSteps(steps, input, { memory: state.memory, approvals: 'ask' });
    finishRun(run, result, { steps, workflows: [], memory: state.memory, input });
    return run;
  };
  const older = preview('old');
  assert.equal(Memory.recall(state.memory, 'last').value, 'old');
  preview('new');
  decideRun(older, true, '', older.occurrenceId);
  assert.equal(older.status, 'Completed');
  assert.equal(Memory.recall(state.memory, 'last').value, 'new');
});
